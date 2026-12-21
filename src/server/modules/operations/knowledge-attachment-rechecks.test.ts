// test-tier: heavy (durable SQLite stores)
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { knowledgeAttachmentPorts } from "@/server/bootstrap/knowledge-content";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import type { KnowledgeAttachmentScope } from "@/server/modules/knowledge";
import type { KnowledgeAttachment, KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { none, presentedBearer } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { createKnowledgeAttachmentOperations } from "./knowledge-attachments";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture } from "./knowledge-writes-fixture";
import type { AnyOperation } from "./operation";

/**
 * D3-2c: the authorization rechecks of `knowledge.create_attachment` and the
 * manifest retries of `knowledge.check_attachment_batch`, integrated over the
 * real SQLite store under strict admission with the controller's retention,
 * the real resolver, grants and verifiers, the bootstrap attachment ports and
 * a real object directory. Synthetic accounts, projects and a five-byte file
 * only, in the fixture's own temporary paths.
 *
 * The access changes at the three places the contract names, each made
 * synchronously so the next check meets a known state:
 *
 * - after the object is published and before the declared commit point
 *   (the upload's first `scope.recheck()`),
 * - after the commit point, detected inside the metadata transaction (the
 *   change is made right after `scope.commit()`, outside the transaction; a
 *   probe row written inside it shows the rollback),
 * - after the durable write and before its release (the composition's
 *   change publisher, which runs in the completion before the release's
 *   fresh decision).
 *
 * The first two wrap only the scope the bootstrap ports hand the service;
 * the third and every preflight run the composition's registered
 * definitions. The runner identifies both families by operation ID, so the
 * records of either are one key space. Answers carry all five public fields.
 * The doubles' versions of the same rules are in
 * `runner.attachment-recheck.test.ts` and `runner.attachment-retry.test.ts`;
 * transport coverage is in `src/server/knowledge-transports.test.ts`.
 */

/** Project grants rows, written directly, as in the `knowledge.create_thread` suite. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, "2026-12-01T12:00:00.000Z"),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.cleanup(); });

const P = "project-a", Q = "project-b";
const LIMITS: KnowledgeAttachmentLimits = Object.freeze({ fileBytes: 16, projectBytes: 64, projectFiles: 4 });
const DATA = Buffer.from("proof");
const sha = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const DIGEST = sha(DATA);

type Composition = Extract<ReturnType<typeof buildOperationsRuntime>, { supported: true }>;
type Row = Record<string, unknown>;
type Answer = { ok: true; value: unknown; replayed: boolean } | { ok: false; error: PublicOperationError };

const notStarted = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, "not_started");
const unknownOutcome = (reason: string) => answer("outcome_unknown", 409, reason, "inspect_first", "unknown");
const read = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, null);
const failed = (error: PublicOperationError) => ({ ok: false, error });
/** The upload's own retry of an unknown attempt (`RECORD_ANSWERS.unknown` of the runner fixture). */
const UNKNOWN_RETRY = unknownOutcome("previous_attempt_outcome_unknown");

const upload = (recordId: string, filename = "proof.txt", projectId = P) =>
  ({ projectId, recordKind: "task", recordId, filename, mediaType: "text/plain", dataBase64: DATA.toString("base64"), sha256: DIGEST });
/** A manifest entry for `DATA` as `proof.txt`; a key needs `mediaType`. */
const entry = (idempotencyKey?: string, extra: Row = {}) =>
  ({ filename: "proof.txt", size: DATA.length, sha256: DIGEST, mediaType: "text/plain", ...(idempotencyKey === undefined ? {} : { idempotencyKey }), ...extra });
const manifest = (recordId: string, files: Row[], projectId = P) => ({ projectId, recordKind: "task", recordId, files });

/** Where the upload lets a test change the world: around the service's two `recheck()` calls and its `commit()`. */
interface Hooks {
  /** After the object is published, before the first recheck (so before the commit point). */
  beforeCheck?: () => void;
  /** Right after `commit()` crossed the point, before the metadata transaction begins. */
  afterCommit?: () => void;
  /** Inside the metadata transaction, before its recheck. */
  inTransaction?: () => void;
}

async function world(limits: KnowledgeAttachmentLimits = LIMITS) {
  const f = await knowledgeFixture("better-auth", { humans: true, grants }); fixtures.push(f);
  const objects = join(f.root, "objects");
  /** Projects notified through the composition's publisher; `late` runs once inside it, then clears. */
  const published: string[] = [];
  const late: { change: (() => void) | null } = { change: null };
  const publish = (projectId: string) => {
    published.push(projectId);
    const change = late.change;
    late.change = null;
    change?.();
  };
  const compose = (installed: KnowledgeAttachmentLimits = limits): Composition => {
    const built = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: publish }, attachments: { objectDirectory: objects, limits: installed } });
    if (!built.supported) throw new Error("expected a supported mode");
    return built;
  };
  const current = { c: compose() };
  const mint = async (listener: "api" | "unix", presented = none(), c = current.c) => {
    const minted = await c.mint(listener, presented, null, {});
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    return minted.context;
  };
  const call = (operation: AnyOperation, context: AuthenticationContext, raw: unknown, idempotencyKey?: string, c = current.c): Promise<Answer> =>
    c.runner.run(operation as never, context, raw, idempotencyKey === undefined ? {} : { idempotencyKey }) as Promise<Answer>;
  const registered = (id: string, c = current.c): AnyOperation => {
    const operation = c.registry.get(id);
    if (!operation) throw new Error(`${id} is not registered`);
    return operation;
  };
  const run = (name: string, context: AuthenticationContext, raw: unknown, idempotencyKey?: string, c = current.c) =>
    call(registered(`knowledge.${name}`, c), context, raw, idempotencyKey, c);
  /**
   * The upload over the bootstrap ports of the current store, publisher and
   * object directory, with `hooks` around the scope the service is given.
   * Everything else, translation included, is the ports' own.
   */
  const hooked = (hooks: Hooks): AnyOperation => {
    const base = knowledgeAttachmentPorts(f.store, projectId => { publish(projectId); }, { objectDirectory: objects, limits });
    return createKnowledgeAttachmentOperations({ ...base, execute(request, scope) {
      if (request.operation !== "create_attachment") return base.execute(request, scope);
      let checks = 0;
      const observed: KnowledgeAttachmentScope = Object.freeze({ ...scope,
        recheck(): void { checks++; (checks === 1 ? hooks.beforeCheck : hooks.inTransaction)?.(); scope.recheck(); },
        commit(candidate: object): void { scope.commit(candidate); hooks.afterCommit?.(); },
      });
      return base.execute(request, observed);
    } }).create_attachment;
  };
  const operator = { context: await mint("unix") };
  /** A task to attach to, written unkeyed by the operator through the mounted content operation. */
  const task = async (projectId = P) => {
    const created = await run("create_task", operator.context, { projectId, title: "Collect evidence", description: "Attach the proof." });
    if (!created.ok) throw new Error(`create_task refused: ${created.error.reason}`);
    return ((created.value as { value: { id: string } }).value).id;
  };
  const agent = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]>) => mint("api", await f.agent(id, roles));
  /** The content-addressed object files, by name (their SHA-256). */
  const objectFiles = () => existsSync(objects)
    ? readdirSync(objects, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => item.name).sort() : [];
  const rows = () => f.admitted(() => f.database.prepare("SELECT id,record_id,filename,size,sha256,created_by FROM knowledge_attachments ORDER BY created_at, id").all() as Row[]);
  const used = async (projectId = P) => {
    const policy = await run("attachment_policy", operator.context, { projectId });
    if (!policy.ok) throw new Error(`attachment_policy refused: ${policy.error.reason}`);
    return (policy.value as { used: unknown }).used;
  };
  /** Inside an admitted phase only (a hook): the record state of `key`, or null. */
  const stateNow = (key: string) =>
    (f.database.prepare("SELECT state FROM operation_idempotency WHERE idempotency_key=?").get(key) as { state: string } | undefined)?.state ?? null;
  const grantCount = (account: string) => f.admitted(() => (f.database.prepare("SELECT count(*) AS n FROM account_grants WHERE account_id=?").get(account) as { n: number }).n);
  /** The next controller start on the same files: a new owner, retention and composition; the operator signs in again. */
  const restart = async () => { await f.reopen(); current.c = compose(); operator.context = await mint("unix"); };
  return { f, objects, published, late, compose, current, mint, call, registered, run, hooked, operator, task, agent, objectFiles, rows, used, stateNow, grantCount, restart };
}
type World = Awaited<ReturnType<typeof world>>;

const attachmentOf = (result: Answer): KnowledgeAttachment => {
  if (!result.ok) throw new Error(`refused: ${result.error.reason}`);
  return (result.value as { value: KnowledgeAttachment }).value;
};
const valueOf = (result: Answer): Row => {
  if (!result.ok) throw new Error(`refused: ${result.error.reason}`);
  return result.value as Row;
};

/** The category, status and reason a refused access answers with; one tuple type, so it spreads into `notStarted`. */
type Denial = readonly [category: string, status: number, reason: string];
type Loss = "revoked" | "downgraded";
/** Access changes, made with raw grant rows inside the admitted phase. */
const losses: Record<Loss, { change: (w: World) => void; denial: Denial }> = {
  revoked: { change: w => grants.remove(w.f.database, "bot"), denial: ["not_found", 404, "resource_not_found"] },
  downgraded: { change: w => { grants.remove(w.f.database, "bot"); grants.insert(w.f.database, "bot", "reader", P); }, denial: ["forbidden", 403, "permission_denied"] },
};
const restore = async (w: World) => { await w.f.revoke("bot"); await w.f.grant("bot", "operator", P); };

describe("knowledge.create_attachment: access lost after the object is published, before the commit point", () => {
  it.each(Object.keys(losses) as Loss[])("%s: not started, the key given back and only an unreferenced object left; with access again the same key uploads afresh on that object", async loss => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task();
    w.published.length = 0;
    const seen: Row[] = [];
    const operation = w.hooked({ beforeCheck: () => {
      // The object is already durable and the attempt only reserved.
      seen.push({ objects: w.objectFiles(), state: w.stateNow("k") });
      losses[loss].change(w);
    } });
    expect(await w.call(operation, bot, upload(T), "k")).toEqual(failed(notStarted(...losses[loss].denial)));
    expect(seen).toEqual([{ objects: [DIGEST], state: "reserved" }]);
    // No metadata, no record, no quota charge, no notification; the object stays, and proves nothing.
    expect(await w.rows()).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    expect(await w.used()).toEqual({ bytes: 0, files: 0 });
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(valueOf(await w.run("attachments", w.operator.context, { projectId: P, recordKind: "task", recordId: T }))).toEqual({ items: [], nextOffset: null });
    expect(w.published).toEqual([]);

    // Access again: the same key is a fresh attempt, publishing onto the existing object.
    await restore(w);
    const fresh = await w.call(w.hooked({}), bot, upload(T), "k");
    expect(fresh).toMatchObject({ ok: true, replayed: false });
    const saved = attachmentOf(fresh);
    expect(saved).toMatchObject({ projectId: P, recordId: T, filename: "proof.txt", size: DATA.length, sha256: DIGEST, createdBy: "bot" });
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(await w.f.records()).toEqual(["k account:bot completed"]);
    expect(await w.used()).toEqual({ bytes: DATA.length, files: 1 });
    expect(valueOf(await w.run("attachment", bot, { projectId: P, attachmentId: saved.id }))).toMatchObject({ attachment: saved, dataBase64: DATA.toString("base64") });
    // A second record of the same content charges its full size again and shares the object.
    expect(attachmentOf(await w.run("create_attachment", bot, upload(T, "copy.txt"), "k-2"))).toMatchObject({ filename: "copy.txt", sha256: DIGEST });
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(await w.used()).toEqual({ bytes: 2 * DATA.length, files: 2 });
    expect(w.published).toEqual([P, P]);
    expect(await w.f.legacyIdempotency()).toBe(0);
  });
});

describe("knowledge.create_attachment: access lost past the commit point, refused inside the metadata transaction", () => {
  it.each(Object.keys(losses) as Loss[])("%s: the metadata rolls back, the started marker survives as unknown, nothing is published; the key stays unknown for the upload and the preflight across a restart", async loss => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    await w.agent("peer", []);
    const T = await w.task();
    w.published.length = 0;
    const seen: Row[] = [];
    const operation = w.hooked({
      afterCommit: () => { losses[loss].change(w); },
      inTransaction: () => {
        seen.push({ state: w.stateNow("k") });
        // A probe row inside the transaction: gone afterwards only if the transaction rolled back.
        grants.insert(w.f.database, "peer", "reader", Q);
      },
    });
    expect(await w.call(operation, bot, upload(T), "k")).toEqual(failed(unknownOutcome(losses[loss].denial[2])));
    // The marker was written before the transaction, which saw it.
    expect(seen).toEqual([{ state: "started" }]);
    expect(await w.grantCount("peer")).toBe(0);
    // No dangling metadata or quota charge; the object stays; the outcome is unknown, never completed.
    expect(await w.rows()).toEqual([]);
    expect(await w.used()).toEqual({ bytes: 0, files: 0 });
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(await w.f.records()).toEqual(["k account:bot unknown"]);
    expect(w.published).toEqual([]);

    // With access again: the upload's retry is the unknown outcome, the preflight's a conflict to inspect; neither writes.
    await restore(w);
    expect(await w.call(w.hooked({}), bot, upload(T), "k")).toEqual(failed(UNKNOWN_RETRY));
    expect(await w.run("check_attachment_batch", bot, manifest(T, [entry("k")]))).toEqual(failed(read("conflict", 409, "previous_attempt_outcome_unknown", "inspect_first")));
    // Durable: the next controller start answers the same.
    await w.restart();
    const again = await w.mint("api", presentedBearer(w.f.agents.get("bot")!));
    expect(await w.run("create_attachment", again, upload(T), "k")).toEqual(failed(UNKNOWN_RETRY));
    expect(await w.run("check_attachment_batch", again, manifest(T, [entry("k")]))).toEqual(failed(read("conflict", 409, "previous_attempt_outcome_unknown", "inspect_first")));
    expect(await w.f.records()).toEqual(["k account:bot unknown"]);
    expect(await w.rows()).toEqual([]);
    expect(w.published).toEqual([]);
    // After inspection, a new key uploads once onto the same object.
    expect(attachmentOf(await w.run("create_attachment", again, upload(T), "k-2"))).toMatchObject({ sha256: DIGEST, createdBy: "bot" });
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(await w.used()).toEqual({ bytes: DATA.length, files: 1 });
    expect(await w.f.records()).toEqual(["k account:bot unknown", "k-2 account:bot completed"]);
    expect(w.published).toEqual([P]);
  });

  it("a project archived after publication keeps the reason project_archived: before the commit point a not-started conflict, past it unknown after the rollback, with no row either way", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    await w.agent("peer", []);
    const T = await w.task();
    w.published.length = 0;
    // Through the store's own project write, inside the admitted phase (not the fixture's helper, which admits again).
    const archive = () => {
      const project = w.f.store.getKnowledgeProject(P)!;
      w.f.store.saveKnowledgeProject({ ...project, status: "archived", revision: project.revision + 1 }, "fixture");
    };
    // The runner's rechecks pass (archiving is no authorization rule); the service's own project check refuses with its
    // typed project_archived fault, which the ports translate to conflict/project_archived. Nothing started: no record.
    expect(await w.call(w.hooked({ beforeCheck: archive }), bot, upload(T), "k-1")).toEqual(failed(notStarted("conflict", 409, "project_archived")));
    expect(await w.f.records()).toEqual([]);
    expect(w.objectFiles()).toEqual([DIGEST]);
    await w.f.setProjectStatus(P, "active");
    // Past the commit point the same refusal comes from inside the metadata transaction: the started marker survives
    // the rollback as unknown and the reason is kept.
    const seen: Row[] = [];
    const inTransaction = () => { seen.push({ state: w.stateNow("k-2") }); grants.insert(w.f.database, "peer", "reader", Q); };
    expect(await w.call(w.hooked({ afterCommit: archive, inTransaction }), bot, upload(T), "k-2")).toEqual(failed(unknownOutcome("project_archived")));
    expect(seen).toEqual([{ state: "started" }]);
    expect(await w.grantCount("peer")).toBe(0);
    expect(await w.f.records()).toEqual(["k-2 account:bot unknown"]);
    // Archived now: the operation's own refusal, before anything is published.
    expect(await w.run("create_attachment", bot, upload(T), "k-3")).toEqual(failed(notStarted("conflict", 409, "project_archived")));
    expect(await w.rows()).toEqual([]);
    expect(await w.used()).toEqual({ bytes: 0, files: 0 });
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(w.published).toEqual([]);
  });
});

describe("knowledge.create_attachment: access lost after the durable write, before its release", () => {
  it("the registered upload: refused once with effect committed, one row and one notification; replays follow current grants, then answer the original", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task();
    w.published.length = 0;
    const mounted = w.registered("knowledge.create_attachment");
    const release = (key = "k") => w.f.release(w.current.c.runner, mounted, bot, upload(T), { idempotencyKey: key });
    const refused = (value: PublicOperationError) => [{ kind: "refuse", value, admitted: 1 }];
    // The publisher runs in the completion after the effect, before the release's fresh decision.
    w.late.change = () => grants.remove(w.f.database, "bot");
    expect((await release()).writes).toEqual(refused(answer("not_found", 404, "resource_not_found", "none", "committed")));
    expect(w.late.change).toBeNull();
    const [row] = await w.rows();
    expect(await w.rows()).toEqual([{ id: row.id, record_id: T, filename: "proof.txt", size: DATA.length, sha256: DIGEST, created_by: "bot" }]);
    expect(await w.f.records()).toEqual(["k account:bot completed"]);
    expect(await w.used()).toEqual({ bytes: DATA.length, files: 1 });
    expect(w.published).toEqual([P]);

    // Revoked: the replay and the preflight conceal it; as a reader the write and the preflight are forbidden.
    expect((await release()).writes).toEqual(refused(notStarted("not_found", 404, "resource_not_found")));
    expect(await w.run("check_attachment_batch", bot, manifest(T, [entry("k")]))).toEqual(failed(read("not_found", 404, "resource_not_found")));
    await w.f.grant("bot", "reader", P);
    expect((await release()).writes).toEqual(refused(notStarted("forbidden", 403, "permission_denied")));
    expect(await w.run("check_attachment_batch", bot, manifest(T, [entry("k")]))).toEqual(failed(read("forbidden", 403, "permission_denied")));
    // Restored: the original answer from the record, every time, without a second row or notification.
    await restore(w);
    const listed = valueOf(await w.run("attachments", bot, { projectId: P, recordKind: "task", recordId: T })).items as KnowledgeAttachment[];
    const again = await release();
    expect(again.writes).toEqual([{ kind: "commit", value: { value: listed[0] }, admitted: 1 }]);
    expect(await release()).toEqual(again);
    expect(valueOf(await w.run("check_attachment_batch", bot, manifest(T, [entry("k")])))).toMatchObject({
      accepted: true, incoming: { bytes: 0, files: 0 }, replayedFiles: ["proof.txt"], violations: [] });
    expect(await w.rows()).toHaveLength(1);
    expect(await w.f.records()).toEqual(["k account:bot completed"]);
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(w.published).toEqual([P]);
  });
});

describe("knowledge.check_attachment_batch: manifest retries against real upload records", () => {
  it("excludes only this principal's completed upload under its key, also above a tighter policy; another principal's key, an unused key and no key are new work", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]), peer = await w.agent("peer", [["operator", P]]), carol = await w.agent("carol", [["operator", P]]);
    const T = await w.task();
    const saved = attachmentOf(await w.run("create_attachment", bot, upload(T), "u-1"));
    // The peer's own key space: the same key is a fresh upload of its own, of another filename.
    expect(attachmentOf(await w.run("create_attachment", peer, upload(T, "peer.txt"), "u-1"))).toMatchObject({ filename: "peer.txt", createdBy: "peer" });
    w.published.length = 0;
    const check = (context: AuthenticationContext, files: Row[], c = w.current.c) => w.run("check_attachment_batch", context, manifest(T, files), undefined, c);
    expect(valueOf(await check(bot, [entry("u-1"), { filename: "next.txt", size: 3, sha256: sha("abc") }]))).toMatchObject({
      accepted: true, incoming: { bytes: 3, files: 1 }, replayedFiles: ["proof.txt"], violations: [] });
    // Under one key each principal meets only its own upload: the peer's is peer.txt, never the bot's proof.txt.
    expect(await check(peer, [entry("u-1")])).toEqual(failed(read("conflict", 409, "idempotency_conflict")));
    expect(valueOf(await check(peer, [entry("u-1", { filename: "peer.txt" })]))).toMatchObject({ accepted: true, replayedFiles: ["peer.txt"] });
    for (const [context, files, name] of [[carol, [entry("u-1")], "another principal's key"], [bot, [entry("u-unused")], "an unused key"], [bot, [entry()], "no key"]] as const) {
      expect(valueOf(await check(context, [...files])), name).toMatchObject({ accepted: true, incoming: { bytes: DATA.length, files: 1 }, replayedFiles: [] });
    }
    // The retained upload must match the entry: another media type conflicts, another size is invalid.
    expect(await check(bot, [entry("u-1", { mediaType: "application/octet-stream" })])).toEqual(failed(read("conflict", 409, "idempotency_conflict")));
    expect(await check(bot, [entry("u-1", { size: DATA.length + 1 })])).toEqual(failed(read("invalid_request", 400, "invalid_input")));
    // A tighter installed policy, already exceeded by the stored rows: a fully confirmed set is still accepted, new work is not.
    const tight = w.compose({ fileBytes: 4, projectBytes: 4, projectFiles: 1 });
    const tightBot = await w.mint("api", presentedBearer(w.f.agents.get("bot")!), tight);
    const confirmed = valueOf(await check(tightBot, [entry("u-1")], tight));
    expect(confirmed).toMatchObject({ accepted: true, incoming: { bytes: 0, files: 0 }, replayedFiles: ["proof.txt"], violations: [] });
    expect((confirmed.policy as { exceeded: unknown[] }).exceeded.length).toBeGreaterThan(0);
    const fresh = valueOf(await check(tightBot, [entry()], tight));
    expect(fresh).toMatchObject({ accepted: false, replayedFiles: [] });
    expect((fresh.violations as Row[]).map(item => item.constraint)).toEqual(["fileBytes", "projectBytes", "projectFiles"]);
    // Reads only: no record, row, object or notification.
    expect((await w.f.records()).sort()).toEqual(["u-1 account:bot completed", "u-1 account:peer completed"]);
    expect((await w.rows()).map(item => item.id)).toContain(saved.id);
    expect(await w.rows()).toHaveLength(2);
    expect(w.objectFiles()).toEqual([DIGEST]);
    expect(w.published).toEqual([]);
  });

  it("decides the key's historical scope first: lost, it conceals the key; visible, another target is an idempotency conflict", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P], ["operator", Q]]);
    const [T, T2, TQ] = [await w.task(), await w.task(), await w.task(Q)];
    expect(attachmentOf(await w.run("create_attachment", bot, upload(T), "u-1"))).toMatchObject({ recordId: T });
    for (const [projectId, recordId] of [[P, T2], [Q, TQ]] as const) {
      expect(await w.run("check_attachment_batch", bot, manifest(recordId, [entry("u-1")], projectId)), projectId).toEqual(failed(read("conflict", 409, "idempotency_conflict")));
    }
    // Project A lost, B kept: the key's record names A, so the caller learns nothing about it; the same entry without its key is plain new work.
    await w.f.revoke("bot");
    await w.f.grant("bot", "operator", Q);
    expect(await w.run("check_attachment_batch", bot, manifest(TQ, [entry("u-1")], Q))).toEqual(failed(read("not_found", 404, "resource_not_found")));
    expect(valueOf(await w.run("check_attachment_batch", bot, manifest(TQ, [entry()], Q)))).toMatchObject({ accepted: true, incoming: { bytes: DATA.length, files: 1 } });
    expect(await w.run("create_attachment", bot, upload(T), "u-1")).toEqual(failed(notStarted("not_found", 404, "resource_not_found")));
    expect(await w.f.records()).toEqual(["u-1 account:bot completed"]);
    expect(await w.rows()).toHaveLength(1);
  });

  it("refuses the preflight of an archived project, even for a confirmed key, while the upload's own retry still replays its answer", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    const T = await w.task();
    const first = await w.run("create_attachment", bot, upload(T), "u-1");
    expect(first).toMatchObject({ ok: true, replayed: false });
    w.published.length = 0;
    await w.f.setProjectStatus(P, "archived");
    expect(await w.run("check_attachment_batch", bot, manifest(T, [entry("u-1")]))).toEqual(failed(read("conflict", 409, "project_archived")));
    // The replay runs no effect, so the archived state does not reach it; a fresh upload is refused before publication.
    expect(await w.run("create_attachment", bot, upload(T), "u-1")).toEqual({ ok: true, value: valueOf(first), replayed: true });
    expect(await w.run("create_attachment", bot, upload(T, "late.txt"), "u-2")).toEqual(failed(notStarted("conflict", 409, "project_archived")));
    expect(await w.used()).toEqual({ bytes: DATA.length, files: 1 });
    await w.f.setProjectStatus(P, "active");
    expect(valueOf(await w.run("check_attachment_batch", bot, manifest(T, [entry("u-1")])))).toMatchObject({ accepted: true, replayedFiles: ["proof.txt"] });
    expect(await w.f.records()).toEqual(["u-1 account:bot completed"]);
    expect(await w.rows()).toHaveLength(1);
    expect(w.published).toEqual([]);
  });
});

// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it } from "vitest";
import { knowledgeContentPorts } from "@/server/bootstrap/knowledge-content";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { KnowledgeError, type KnowledgeContentScope } from "@/server/modules/knowledge";
import type { SqliteStateStore } from "@/server/sqlite-store";
import { parseKnowledgeContent } from "@/shared/contracts/knowledge-content";
import { FRESH_LOGIN_WINDOW_MS, type ProjectId, type PublicOperationError } from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { none, NOW, presentedBearer } from "./adapters/credential-verifier-fixture";
import type { AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import { createKnowledgeContentOperations, type KnowledgeContentPorts } from "./knowledge-content";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode, type Written } from "./knowledge-writes-fixture";
import type { AnyOperation, Operation } from "./operation";

/**
 * D3-2a: `knowledge.approve_memory` over the real SQLite store, resolver,
 * grants, verifiers and retention, built from the bootstrap ports
 * (`knowledgeContentPorts`) that the composition mounts since D3-2b, and
 * released through `mutationRelease` as the transports call it (D2b-2). Most
 * cases build their own definitions over those ports so a port can be
 * replaced; one case runs the composition's registered operation itself. Every answer is compared with its five
 * public fields; memory rows, memory history, the operations idempotency
 * records and `knowledge_idempotency` are read through the real gate.
 */
/** Project grants rows, written directly, as in the `knowledge.create_thread` suite. */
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
type Row = Record<string, unknown>;
type Released = { result: unknown; writes: Written[] };

const iso = (time: number) => new Date(time).toISOString();
const committed = { status: "committed" };
const notStarted = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, "not_started");
const refused = (value: PublicOperationError) => [{ kind: "refuse", value, admitted: 1 }];
const masked = refused(notStarted("not_found", 404, "resource_not_found"));
const stale = refused(notStarted("login_stale", 403, "fresh_login_required", "reauthenticate"));
const memoryInput = (projectId: string) => ({
  projectId, title: "Adopt the release plan", body: "We adopt the plan.", category: "decision", tags: [], legacyId: null,
  sources: [{ kind: "external", label: "Plan", url: "https://example.test/plan" }],
});
const approval = (projectId: string, memoryId: string, expectedRevision = 1) => ({ projectId, memoryId, expectedRevision });
/** The released `{ value }` of an approval at revision 2 by `principalId` at `at`. */
const approved = (memoryId: string, principalId: string, at: number) =>
  ({ value: expect.objectContaining({ id: memoryId, revision: 2, approval: { revision: 2, principalId, approvedAt: iso(at) } }) });
const approvedWrite = (memoryId: string, principalId: string, at: number) => [{ kind: "commit", value: approved(memoryId, principalId, at), admitted: 1 }];
const baseState = () => ({
  changeNote: "Recorded the decision.",
  outcome: { known: false },
  blockers: [],
  nextStep: { known: false },
  ownerDecision: { state: "not_needed" },
  delivery: { merge: { applies: false }, ci: { known: false }, review: { applies: false }, evidence: { known: false }, deploy: { applies: false } },
});
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const runnable = (operation: AnyOperation): Operation<any, any, any> => {
  if (operation.kind === "stream" || operation.kind === "query") throw new Error(`${operation.id} is not a read or mutation`);
  return operation;
};

async function world(mode: Mode = "better-auth") {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  const built = buildOperationsRuntime(f.runtimeOptions());
  if (!built.supported) throw new Error("expected a supported mode");
  const c: Composition = built;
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
  /** Projects notified through the helper's total publisher. */
  const published: string[] = [];
  const ports = (publish: (projectId: string) => void = projectId => { published.push(projectId); }) => knowledgeContentPorts(f.store, publish);
  const ops = (overrides: Partial<KnowledgeContentPorts> = {}) => createKnowledgeContentOperations({ ...ports(), ...overrides });
  const approve = (context: AuthenticationContext, raw: unknown, key?: string, operations = ops()): Promise<Released> =>
    f.release(c.runner, operations.approve_memory, context, raw, key === undefined ? {} : { idempotencyKey: key });
  /** A decision memory written by the local operator; the notifications start empty again. */
  const seed = async (projectId = "project-a") => {
    const created = await f.release(c.runner, ops().create_memory, await mint("unix"), memoryInput(projectId));
    expect(created.result).toEqual(committed);
    published.length = 0;
    return (created.writes[0].value as { value: { id: string } }).value.id;
  };
  /** A human with the given project roles and a password login at the current clock; `relogin` signs in again now. */
  const person = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]>) => {
    const h = await f.human(id, roles);
    return {
      context: () => mint("api", h.presented, h.session),
      relogin: () => mint("api", h.presented, f.provider.passwordLogin(`subject-${id}`)),
    };
  };
  const memory = (id: string) => f.admitted(() => {
    const row = f.database.prepare("SELECT revision,approval_json FROM knowledge_memories WHERE id=?").get(id) as { revision: number; approval_json: string | null };
    return { revision: row.revision, approval: row.approval_json === null ? null : JSON.parse(row.approval_json) as unknown };
  });
  const history = () => f.admitted(() => f.database.prepare(
    "SELECT record_id,operation,principal_id,authentication_method,revision FROM knowledge_history WHERE record_kind='memory' ORDER BY id").all() as Row[]);
  return { f, c, mint, offline, published, ports, ops, approve, seed, person, memory, history };
}
type World = Awaited<ReturnType<typeof world>>;

/** The owner consent the task-state read derives from a task citing `memoryId` at revision 2 as its recorded decision. */
async function consentFor(w: World, memoryId: string) {
  const unix = await w.mint("unix");
  const ops = w.ops();
  const task = await w.f.release(w.c.runner, ops.create_task, unix, { projectId: "project-a", title: "Release", description: "Ship the release." });
  expect(task.result).toEqual(committed);
  const taskId = (task.writes[0].value as { value: { id: string } }).value.id;
  const state = { ...baseState(), ownerDecision: { state: "recorded", decisionRef: { id: memoryId, revision: 2 } } };
  expect((await w.f.release(w.c.runner, ops.update_task_state, unix, { projectId: "project-a", taskId, expectedRevision: 1, state })).result).toEqual(committed);
  const read = await w.c.runner.run(runnable(ops.task_state), unix, { projectId: "project-a", taskId });
  if (!read.ok) throw new Error(`task_state refused: ${read.error.reason}`);
  const { ownerConsent, approvalMethod } = (read.value as { assessment: { ownerConsent: unknown; approvalMethod: unknown } }).assessment;
  return { ownerConsent, approvalMethod };
}

describe("knowledge.approve_memory: trusted author", () => {
  it("a fresh maintainer approves as themselves: memory and history carry the account and provider_session; a replay repeats it without work", async () => {
    const w = await world();
    const id = await w.seed();
    const ada = await (await w.person("ada", [["maintainer", "project-a"]])).context();
    const first = await w.approve(ada, approval("project-a", id), "k");
    expect(first.result).toEqual(committed);
    expect(first.writes).toEqual(approvedWrite(id, "ada", NOW));
    expect(await w.memory(id)).toEqual({ revision: 2, approval: { revision: 2, principalId: "ada", approvedAt: iso(NOW) } });
    expect(await w.history()).toEqual([
      { record_id: id, operation: "created", principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: "local_socket", revision: 1 },
      { record_id: id, operation: "approved", principal_id: "ada", authentication_method: "provider_session", revision: 2 },
    ]);
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
    expect(w.published).toEqual(["project-a"]);
    // The replay: the same answer from the record, no second write, history row or notification.
    expect(await w.approve(ada, approval("project-a", id), "k")).toEqual(first);
    expect(await w.history()).toHaveLength(2);
    expect(w.published).toEqual(["project-a"]);
    // An unkeyed repeat runs fresh: the Knowledge module's revision conflict, translated before the commit point.
    expect((await w.approve(ada, approval("project-a", id))).writes).toEqual(refused(notStarted("conflict", 409, "revision_conflict")));
    expect(await w.history()).toHaveLength(2);
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
    // Only the operations record exists; the legacy table is neither read nor written.
    expect(await w.f.legacyIdempotency()).toBe(0);
  });

  it("refuses an archived memory as invalid_input and an archived project as project_archived, before any effect", async () => {
    const w = await world();
    const [archived, other] = [await w.seed(), await w.seed()];
    const ada = await (await w.person("ada", [["maintainer", "project-a"]])).context();
    expect((await w.f.release(w.c.runner, w.ops().archive_memory, await w.mint("unix"), approval("project-a", archived))).result).toEqual(committed);
    w.published.length = 0;
    // The module's own refusal ("restore archived memory first") reaches the caller only as its fixed category and reason.
    expect((await w.approve(ada, approval("project-a", archived, 2), "k1")).writes).toEqual(refused(notStarted("invalid_request", 400, "invalid_input")));
    // The operation refuses the archived project itself; the module's invalid_request never answers for it.
    await w.f.setProjectStatus("project-a", "archived");
    expect((await w.approve(ada, approval("project-a", other), "k2")).writes).toEqual(refused(notStarted("conflict", 409, "project_archived")));
    expect(await w.memory(other)).toEqual({ revision: 1, approval: null });
    expect((await w.history()).filter(row => row.operation === "approved")).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([]);
  });

  it("takes no approver, method or consent from input, and refuses agents and humans without knowledge:approve before any effect", async () => {
    const w = await world();
    const id = await w.seed();
    const ada = await (await w.person("ada", [["maintainer", "project-a"]])).context();
    for (const extra of [{ principalId: "installation" }, { approvedBy: "ada" }, { authenticationMethod: "installation_token" },
      { approval: { principalId: "installation" } }, { ownerConsent: "approved" }, { idempotencyKey: "k" }]) {
      const released = await w.approve(ada, { ...approval("project-a", id), ...extra }, "k");
      expect(released.writes, JSON.stringify(extra)).toEqual([{ kind: "refuse", value: expect.objectContaining({ category: "invalid_request", effect: "not_started" }), admitted: 1 }]);
    }
    // An agent with write access is human_only, on either surface; one without access sees nothing.
    for (const listener of ["api", "mcp"] as const) {
      const bot = await w.mint(listener, await w.f.agent(`bot-${listener}`, [["operator", "project-a"]]));
      expect((await w.approve(bot, approval("project-a", id), "k")).writes, listener).toEqual(refused(notStarted("forbidden", 403, "human_only")));
    }
    const stranger = await w.mint("api", await w.f.agent("stranger", [["operator", "project-b"]]));
    expect((await w.approve(stranger, approval("project-a", id), "k")).writes).toEqual(masked);
    for (const [account, role] of [["pat", "operator"], ["rea", "reader"]] as const) {
      const context = await (await w.person(account, [[role, "project-a"]])).context();
      expect((await w.approve(context, approval("project-a", id), "k")).writes, role).toEqual(refused(notStarted("forbidden", 403, "permission_denied")));
    }
    expect(await w.memory(id)).toEqual({ revision: 1, approval: null });
    expect(await w.history()).toHaveLength(1);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([]);
  });

  it("records the approver's method: owner consent accepts the installation token, never a provider session or the local operator", async () => {
    const human = await world();
    const byPerson = await human.seed();
    const ada = await (await human.person("ada", [["maintainer", "project-a"]])).context();
    expect((await human.approve(ada, approval("project-a", byPerson))).result).toEqual(committed);
    expect(await consentFor(human, byPerson)).toEqual({ ownerConsent: "approved_method_not_accepted", approvalMethod: "provider_session" });

    const token = await world("token");
    const [byToken, bySocket] = [await token.seed(), await token.seed()];
    expect((await token.approve(await token.mint("api", presentedBearer(token.f.installationSecret)), approval("project-a", byToken))).result).toEqual(committed);
    expect((await token.approve(await token.mint("unix"), approval("project-a", bySocket))).result).toEqual(committed);
    expect(await consentFor(token, byToken)).toEqual({ ownerConsent: "approved", approvalMethod: "installation_token" });
    expect(await consentFor(token, bySocket)).toEqual({ ownerConsent: "approved_method_not_accepted", approvalMethod: "local_socket" });
  });
});

describe("knowledge.approve_memory: the composition's registered operation (D3-2b)", () => {
  it("approves like the helper's definition, publishes once through the composition's publisher, replays without a second, and stays human_only", async () => {
    const w = await world();
    const id = await w.seed();
    // A composition with its own publisher, as the controller passes it; its registry, runner and mint only.
    const notified: string[] = [];
    const built = buildOperationsRuntime({ ...w.f.runtimeOptions(), knowledge: { changed: (projectId: string) => { notified.push(projectId); } } });
    if (!built.supported) throw new Error("expected a supported mode");
    const mounted = built.registry.get("knowledge.approve_memory");
    expect(mounted?.kind).toBe("mutation");
    const mint = async (listener: "api" | "mcp", presented: Parameters<Composition["mint"]>[1], session: Parameters<Composition["mint"]>[2] = null) => {
      const minted = await built.mint(listener, presented, session, {});
      if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
      return minted.context;
    };
    const run = (context: AuthenticationContext, raw: unknown, key: string) => w.f.release(built.runner, mounted!, context, raw, { idempotencyKey: key });
    const h = await w.f.human("ada", [["maintainer", "project-a"]]);
    const ada = await mint("api", h.presented, h.session);
    const first = await run(ada, approval("project-a", id), "k");
    expect(first.result).toEqual(committed);
    expect(first.writes).toEqual(approvedWrite(id, "ada", NOW));
    expect(await w.memory(id)).toEqual({ revision: 2, approval: { revision: 2, principalId: "ada", approvedAt: iso(NOW) } });
    // The composition's publisher, not the helper's: exactly one notification for the fresh write.
    expect(notified).toEqual(["project-a"]);
    expect(w.published).toEqual([]);
    expect(await run(ada, approval("project-a", id), "k")).toEqual(first);
    expect(notified).toEqual(["project-a"]);
    expect(await w.history()).toHaveLength(2);
    // Negative control on the same mounted operation: an agent with write access is human_only, with no effect.
    const bot = await mint("mcp", await w.f.agent("bot", [["operator", "project-a"]]));
    expect((await run(bot, approval("project-a", id, 2), "k-bot")).writes).toEqual(refused(notStarted("forbidden", 403, "human_only")));
    expect(await w.history()).toHaveLength(2);
    expect(notified).toEqual(["project-a"]);
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
  });
});

describe("knowledge.approve_memory: fresh login and masking", () => {
  it("is fresh one millisecond inside the window and stale at its end, with no effect; a new login approves", async () => {
    const w = await world();
    const [first, second] = [await w.seed(), await w.seed()];
    const ada = await w.person("ada", [["maintainer", "project-a"]]);
    const context = await ada.context();
    w.f.clock.now = NOW + FRESH_LOGIN_WINDOW_MS - 1;
    expect((await w.approve(context, approval("project-a", first), "k1")).writes).toEqual(approvedWrite(first, "ada", NOW + FRESH_LOGIN_WINDOW_MS - 1));
    w.f.clock.now = NOW + FRESH_LOGIN_WINDOW_MS;
    expect((await w.approve(context, approval("project-a", second), "k2")).writes).toEqual(stale);
    expect(await w.memory(second)).toEqual({ revision: 1, approval: null });
    expect(await w.f.records()).toEqual(["k1 account:ada completed"]);
    expect(w.published).toEqual(["project-a"]);
    // The refusal kept no record, so the same key runs fresh under the new login.
    expect((await w.approve(await ada.relogin(), approval("project-a", second), "k2")).writes).toEqual(approvedWrite(second, "ada", NOW + FRESH_LOGIN_WINDOW_MS));
    expect(await w.f.records()).toEqual(["k1 account:ada completed", "k2 account:ada completed"]);
    expect(w.published).toEqual(["project-a", "project-a"]);
  });

  it("masks a foreign or missing memory as not_found before the fresh-login check, even on a stale login", async () => {
    const w = await world();
    const own = await w.seed("project-a"), foreign = await w.seed("project-b");
    const ada = await w.person("ada", [["maintainer", "project-a"]]);
    const bob = await w.person("bob", [["maintainer", "project-a"], ["maintainer", "project-b"]]);
    const [adaStale, bobStale] = [await ada.context(), await bob.context()];
    w.f.clock.now = NOW + FRESH_LOGIN_WINDOW_MS;
    const cases: Array<[string, AuthenticationContext, string, string, unknown]> = [
      ["ada: the other project's memory under her project", adaStale, "project-a", foreign, masked],
      ["ada: a missing memory", adaStale, "project-a", "missing-memory", masked],
      ["ada: a project she cannot see", adaStale, "project-b", foreign, masked],
      ["bob reads both projects: still foreign under project-a", bobStale, "project-a", foreign, masked],
      ["bob: the other direction", bobStale, "project-b", own, masked],
      ["bob: a missing memory", bobStale, "project-b", "missing-memory", masked],
      // Positive controls: an own, visible memory reveals only the stale login.
      ["ada: her own memory", adaStale, "project-a", own, stale],
      ["bob: his own memory in project-b", bobStale, "project-b", foreign, stale],
    ];
    for (const [label, context, projectId, memoryId, expected] of cases) {
      expect((await w.approve(context, approval(projectId, memoryId), "k")).writes, label).toEqual(expected);
    }
    // A new login changes nothing about masking; the own memory then approves.
    const bobFresh = await bob.relogin();
    expect((await w.approve(bobFresh, approval("project-a", foreign), "k")).writes).toEqual(masked);
    expect(await w.memory(foreign)).toEqual({ revision: 1, approval: null });
    expect((await w.approve(bobFresh, approval("project-b", foreign), "k")).writes).toEqual(approvedWrite(foreign, "bob", NOW + FRESH_LOGIN_WINDOW_MS));
    expect(await w.memory(own)).toEqual({ revision: 1, approval: null });
    expect(await w.f.records()).toEqual(["k account:bob completed"]);
    expect(w.published).toEqual(["project-b"]);
  });

  it.each(["token", "open"] as const)("the installation (%s mode) approves without any login, as itself", async mode => {
    const w = await world(mode);
    const id = await w.seed();
    w.f.clock.now = NOW + 10 * FRESH_LOGIN_WINDOW_MS;
    const installation = mode === "token" ? await w.mint("api", presentedBearer(w.f.installationSecret)) : await w.mint("mcp");
    expect((await w.approve(installation, approval("project-a", id), "k")).writes).toEqual(approvedWrite(id, "installation", NOW + 10 * FRESH_LOGIN_WINDOW_MS));
    expect((await w.history()).at(-1)).toEqual({ record_id: id, operation: "approved", principal_id: "installation",
      authentication_method: mode === "token" ? "installation_token" : "none", revision: 2 });
    expect(await w.f.records()).toEqual(["k installation completed"]);
    expect(w.published).toEqual(["project-a"]);
  });

  it("the local operator approves without any login in every mode, over local_socket or local_lock", async () => {
    for (const mode of ["open", "token", "better-auth"] as const) {
      const w = await world(mode);
      const [viaSocket, viaLock] = [await w.seed(), await w.seed()];
      w.f.clock.now = NOW + 10 * FRESH_LOGIN_WINDOW_MS;
      expect((await w.approve(await w.mint("unix"), approval("project-a", viaSocket), "k")).writes, mode)
        .toEqual(approvedWrite(viaSocket, OPERATOR_PRINCIPAL_ID, NOW + 10 * FRESH_LOGIN_WINDOW_MS));
      expect((await w.approve(await w.offline(), approval("project-a", viaLock))).writes, mode)
        .toEqual(approvedWrite(viaLock, OPERATOR_PRINCIPAL_ID, NOW + 10 * FRESH_LOGIN_WINDOW_MS));
      expect((await w.history()).filter(row => row.operation === "approved"), mode).toEqual([
        { record_id: viaSocket, operation: "approved", principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: "local_socket", revision: 2 },
        { record_id: viaLock, operation: "approved", principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: "local_lock", revision: 2 },
      ]);
      expect(await w.f.records(), mode).toEqual(["k operator completed"]);
    }
  });
});

describe("knowledge.approve_memory: access lost around the effect", () => {
  const downgrade = (w: World, account: string) => () => {
    grants.remove(w.f.database, account);
    grants.insert(w.f.database, account, "operator", "project-a");
  };

  it("grants revoked or downgraded during the effect: one durable approval, the release and a replay refused, a regrant replays the original answer", async () => {
    const w = await world();
    const cases = [
      { account: "cut", change: () => grants.remove(w.f.database, "cut"),
        first: answer("not_found", 404, "resource_not_found", "none", "committed"), replay: notStarted("not_found", 404, "resource_not_found") },
      { account: "down", change: downgrade(w, "down"),
        first: answer("forbidden", 403, "permission_denied", "none", "committed"), replay: notStarted("forbidden", 403, "permission_denied") },
    ];
    for (const { account, change, first, replay } of cases) {
      const id = await w.seed();
      const context = await (await w.person(account, [["maintainer", "project-a"]])).context();
      const base = w.ports();
      let changes = 0;
      // The access changes inside the admitted effect, after the store's transaction returned.
      const changing = w.ops({ execute: (request, scope) => { const result = base.execute(request, scope); change(); changes++; return result; } });
      expect((await w.approve(context, approval("project-a", id), "k", changing)).writes, account).toEqual(refused(first));
      expect(changes).toBe(1);
      expect(await w.memory(id)).toEqual({ revision: 2, approval: { revision: 2, principalId: account, approvedAt: iso(NOW) } });
      expect(await w.f.records()).toContain(`k account:${account} completed`);
      expect(w.published).toEqual(["project-a"]);
      // The replay takes a fresh decision on current grants.
      expect((await w.approve(context, approval("project-a", id), "k")).writes, account).toEqual(refused(replay));
      // A regrant answers with the original result from the record, every time, without work.
      await w.f.grant(account, "maintainer", "project-a");
      const again = await w.approve(context, approval("project-a", id), "k");
      expect(again.writes, account).toEqual(approvedWrite(id, account, NOW));
      expect(await w.approve(context, approval("project-a", id), "k")).toEqual(again);
      expect((await w.history()).filter(row => row.record_id === id).map(row => [row.operation, row.principal_id, row.authentication_method]))
        .toEqual([["created", OPERATOR_PRINCIPAL_ID, "local_socket"], ["approved", account, "provider_session"]]);
      expect(w.published).toEqual(["project-a"]);
    }
    expect((await w.f.records()).sort()).toEqual(["k account:cut completed", "k account:down completed"]);
    expect(await w.f.legacyIdempotency()).toBe(0);
  });

  it("access lost at the final release (revoked, downgraded or a login gone stale): refused once committed; access again replays the original answer", async () => {
    const w = await world();
    const cases = [
      { account: "late-cut", change: () => { grants.remove(w.f.database, "late-cut"); },
        first: answer("not_found", 404, "resource_not_found", "none", "committed"), replay: notStarted("not_found", 404, "resource_not_found") },
      { account: "late-down", change: downgrade(w, "late-down"),
        first: answer("forbidden", 403, "permission_denied", "none", "committed"), replay: notStarted("forbidden", 403, "permission_denied") },
      // Last: the clock stays past the window afterwards.
      { account: "late-stale", change: () => { w.f.clock.now = NOW + FRESH_LOGIN_WINDOW_MS; },
        first: answer("login_stale", 403, "fresh_login_required", "none", "committed"), replay: notStarted("login_stale", 403, "fresh_login_required", "reauthenticate") },
    ];
    for (const { account, change, first, replay } of cases) {
      const id = await w.seed();
      const person = await w.person(account, [["maintainer", "project-a"]]);
      const context = await person.context();
      let changes = 0;
      // The publisher runs in the completion after the effect, before the release's fresh decision.
      const late = createKnowledgeContentOperations(w.ports(projectId => { w.published.push(projectId); change(); changes++; }));
      expect((await w.approve(context, approval("project-a", id), "k", late)).writes, account).toEqual(refused(first));
      expect(changes).toBe(1);
      expect(await w.memory(id)).toEqual({ revision: 2, approval: { revision: 2, principalId: account, approvedAt: iso(NOW) } });
      expect(w.published).toEqual(["project-a"]);
      expect((await w.approve(context, approval("project-a", id), "k")).writes, account).toEqual(refused(replay));
      let again: AuthenticationContext = context;
      if (account === "late-stale") again = await person.relogin();
      else await w.f.grant(account, "maintainer", "project-a");
      const replayed = await w.approve(again, approval("project-a", id), "k");
      expect(replayed.writes, account).toEqual(approvedWrite(id, account, NOW));
      expect(await w.approve(again, approval("project-a", id), "k")).toEqual(replayed);
      expect((await w.history()).filter(row => row.record_id === id).map(row => row.operation)).toEqual(["created", "approved"]);
      expect(w.published).toEqual(["project-a"]);
    }
    expect((await w.f.records()).sort()).toEqual(["k account:late-cut completed", "k account:late-down completed", "k account:late-stale completed"]);
    expect(await w.f.legacyIdempotency()).toBe(0);
  });
});

describe("knowledgeContentPorts (the bootstrap ports the composition mounts)", () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it("reads the project status and the author row through the store's thread writer and makes UUID record IDs", async () => {
    const w = await world();
    const ports = w.ports();
    expect(Object.isFrozen(ports)).toBe(true);
    await w.f.setProjectStatus("project-b", "archived");
    expect(await w.f.admitted(() => [ports.projectStatus("project-a"), ports.projectStatus("project-b"), ports.projectStatus("missing")]))
      .toEqual(["active", "archived", null]);
    expect(await w.f.admitted(() => [ports.principal(OPERATOR_PRINCIPAL_ID), ports.principal("installation"), ports.principal("nobody")]))
      .toEqual([{ kind: "operator", status: "active" }, { kind: "installation", status: "active" }, null]);
    const ids = [ports.id(), ports.id()];
    for (const id of ids) expect(id).toMatch(UUID);
    expect(ids[0]).not.toBe(ids[1]);
    // D3-2b: construction touches no store method; the thread writer is taken on first use and kept.
    let taken = 0;
    const lazy = knowledgeContentPorts({ knowledgeThreadWriter: () => { taken++; return { projectStatus: () => "active", principal: () => null }; } } as unknown as SqliteStateStore,
      () => undefined);
    expect(taken).toBe(0);
    expect([lazy.projectStatus("project-a"), lazy.principal("nobody"), lazy.projectStatus("project-b")]).toEqual(["active", null, "active"]);
    expect(taken).toBe(1);
  });

  it("keeps the publisher total: a throw, a rejection and a hostile thenable never escape, and a real approval stays completed", async () => {
    const w = await world();
    const calls: string[] = [];
    // D3-2b: the port forwards the project and the writing operation's ID.
    const publishers: Array<(projectId: string, operationId: string) => unknown> = [
      (projectId, operationId) => { calls.push(`${projectId} ${operationId}`); throw new Error("subscriber gone /secret"); },
      (projectId, operationId) => { calls.push(`${projectId} ${operationId}`); return Promise.reject(new Error("later")); },
      (projectId, operationId) => { calls.push(`${projectId} ${operationId}`); return { get then() { throw new Error("getter"); } }; },
      (projectId, operationId) => { calls.push(`${projectId} ${operationId}`); return { then: (_resolve: unknown, reject: (error: unknown) => void) => reject(new Error("thenable")) }; },
    ];
    for (const publish of publishers) {
      expect(() => knowledgeContentPorts(w.f.store, publish).changed("project-a" as ProjectId, "knowledge.approve_memory")).not.toThrow();
    }
    expect(calls).toEqual(Array(4).fill("project-a knowledge.approve_memory"));
    // Let absorbed rejections settle inside this test: an unhandled one fails the run.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(() => knowledgeContentPorts(w.f.store, "publish" as never)).toThrow(TypeError);
    // Through a real release: the throwing publisher is called once and the record is completed, not unknown.
    const id = await w.seed();
    const ada = await (await w.person("ada", [["maintainer", "project-a"]])).context();
    const throwing = createKnowledgeContentOperations(knowledgeContentPorts(w.f.store, (projectId, operationId) => { calls.push(`${projectId} ${operationId}`); throw new Error("gone"); }));
    expect((await w.approve(ada, approval("project-a", id), "k", throwing)).writes).toEqual(approvedWrite(id, "ada", NOW));
    expect(calls).toHaveLength(5);
    expect(calls[4]).toBe("project-a knowledge.approve_memory");
    expect(await w.f.records()).toEqual(["k account:ada completed"]);
  });

  it("translates only a KnowledgeError, to fixed reasons without its message, and passes every other throw unchanged", () => {
    const thread = { knowledgeThreadWriter: () => ({ projectStatus: () => null, principal: () => null }) };
    const failing = (thrown: unknown) => ({ ...thread, getMemory: () => { throw thrown; } }) as unknown as SqliteStateStore;
    const request = parseKnowledgeContent("memory", { projectId: "project-a", memoryId: "m1" });
    const scope: KnowledgeContentScope = { now: iso(NOW), id: () => "unused", commit: () => undefined };
    const thrownBy = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } return "returned"; };
    const outcome = (thrown: unknown) => thrownBy(() => knowledgeContentPorts(failing(thrown), () => undefined).execute(request, scope));
    const translations: Array<[string, string, string]> = [
      ["not_found", "not_found", "resource_not_found"], ["revision_conflict", "conflict", "revision_conflict"],
      ["invalid_request", "invalid_request", "invalid_input"], ["limit_exceeded", "payload_too_large", "limit_exceeded"],
      ["idempotency_conflict", "internal", "unexpected_knowledge_error"], ["unheard_of", "internal", "unexpected_knowledge_error"],
    ];
    for (const [code, category, reason] of translations) {
      const error = outcome(new KnowledgeError(code as never, "Secret detail at /var/lib/knowledge.", 7, { violations: [], recovery: "Secret recovery." }));
      expect(error, code).toBeInstanceOf(OperationError);
      expect((error as OperationError).toPublic(), code).toMatchObject({ category, reason, effect: null });
      expect((error as OperationError).message, code).toBe(`${category}: ${reason}`);
      expect((error as OperationError).cause, code).toBeUndefined();
    }
    // A code behind an accessor is never run or trusted.
    let read = 0;
    const accessor = Object.defineProperty(new KnowledgeError("not_found", "m"), "code", { get: () => { read++; return "not_found"; } });
    expect((outcome(accessor) as OperationError).toPublic()).toMatchObject({ category: "internal", reason: "unexpected_knowledge_error" });
    expect(read).toBe(0);
    // Everything else passes by identity: the module's TypeError, an OperationError, a lookalike and a non-error.
    for (const thrown of [new TypeError("invariant"), new OperationError("conflict", "project_archived"),
      Object.assign(new Error("lookalike"), { name: "KnowledgeError", code: "not_found" }), "text"]) {
      expect(outcome(thrown)).toBe(thrown);
    }
  });

  it("passes the commit point's refusal unchanged and never reaches the store's write", () => {
    let saved = 0;
    const stored = { id: "m1", projectId: "project-a", title: "T", body: "B", category: "decision", tags: [], legacyId: null,
      sources: [{ kind: "external", label: "L", url: "https://example.test/" }], status: "active", approval: null, supersededBy: null,
      revision: 1, createdBy: "operator", createdAt: iso(NOW), updatedAt: iso(NOW) };
    const store = {
      knowledgeThreadWriter: () => ({ projectStatus: () => "active", principal: () => null }),
      getKnowledgeProject: () => ({ id: "project-a", status: "active" }),
      getMemory: () => stored,
      saveMemory: () => { saved++; throw new Error("unreachable"); },
    } as unknown as SqliteStateStore;
    const refusal = new OperationError("payload_too_large", "result_too_large");
    let candidates = 0;
    const scope: KnowledgeContentScope = {
      now: iso(NOW), id: () => "unused", actor: { principalId: "ada", authenticationMethod: "provider_session" },
      commit: () => { candidates++; throw refusal; },
    };
    let thrown: unknown;
    try { knowledgeContentPorts(store, () => undefined).execute(parseKnowledgeContent("approve_memory", approval("project-a", "m1")), scope); } catch (error) { thrown = error; }
    expect(thrown).toBe(refusal);
    expect(candidates).toBe(1);
    expect(saved).toBe(0);
  });
});

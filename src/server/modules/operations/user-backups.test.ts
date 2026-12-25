import { describe, expect, it } from "vitest";
import type { AccountId, ProjectId, PublicOperationError, Role } from "@/shared/contracts/operations";
import { userBackupMutationIds, userBackupOperationIds, type UserBackupOperationId } from "@/shared/contracts/user-backup-operations";
import type { UserBackupResult, UserExportResultDto } from "@/shared/contracts/user-backup-results";
import { SqliteResourceResolver, type ProjectDirectoryReader } from "./adapters/sqlite-resolver";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import type { MutationOperation, Operation } from "./operation";
import { createWorld, MemoryIdempotency, P, presented } from "./operations-fixture";
import type { StoredPrincipal } from "./requirements";
import { OperationRunner, type RunResult } from "./runner";
import { recordingDelivery } from "./runner-fixture";
import type { UserBackupOperationPorts } from "./user-backup-ports";
import { createUserBackupOperations } from "./user-backups";

/**
 * D3-10: the seven export schedule definitions through the real runner,
 * decision and SQLite resolver, over in-memory schedules and files. The real
 * schedules, store and transports are covered by
 * `user-backups-transports.test.ts`.
 */
const PROJECT_A = P("project-a"), PROJECT_B = P("project-b");
const AT = "2026-12-24T10:00:00.000Z", CONTENT = "FAKE_DISCUSSION_CONTENT", HOST_PATH = "/secret/exports";
const uuid = (family: number, index: number) => `${String(family).repeat(8)}-0000-4000-8000-${String(index).padStart(12, "0")}`;
const MISSING = uuid(9, 9), CONFIRMATION = "c".repeat(64);
const settings = { projectId: "project-a", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 3600, retainCount: 2, retainDays: 30 } as const;

const ids = userBackupOperationIds;
const RECOVERY = ["user_export.recovery_list", "user_export.recovery_preview", "user_export.recovery_cleanup"] as const;
const refusedEffect = (id: UserBackupOperationId) => userBackupMutationIds.some(mutation => mutation === id) ? "not_started" : null;

interface Schedule { projectId: string; owner: StoredPrincipal; version: number }
interface Export { executionId: string; scheduleId: string; projectId: string; owner: StoredPrincipal }
type Kind = "human" | "agent";
interface Caller { id: AccountId; context: AuthenticationContext }

function fixture(options: { configured?: boolean } = {}) {
  const world = createWorld();
  const project = (id: string) => ({ id, status: "active" as const });
  const directory: ProjectDirectoryReader = {
    registration: () => null,
    project: id => id === PROJECT_A || id === PROJECT_B ? project(id) : null,
    projects: () => [PROJECT_A, PROJECT_B].map(project),
  };
  const schedules = new Map<string, Schedule>(), exports: Export[] = [];
  /** What the ports did, in order. */
  const calls: string[] = [];
  const hooks: { beforeCommit?: () => void; committed?: () => void; answer?: (raw: unknown) => unknown } = {};
  const asked = (name: string) => { expect(world.admission.admitted).toBe(true); calls.push(name); };
  // The hook stands for an adapter that breaks its contract.
  const answered = <T>(raw: T): T => (hooks.answer ? hooks.answer(raw) : raw) as T;
  const result = ({ executionId, scheduleId, projectId }: Export): UserExportResultDto =>
    ({ executionId, scheduleId, projectId, version: 1, dueAt: AT, finishedAt: AT, state: "succeeded", reason: null, available: true });
  const recoverable = { state: "succeeded", recoveryState: "publication", dueAt: AT, finishedAt: AT, bytes: 10 } as const;
  const ports: UserBackupOperationPorts = {
    resolveSchedule: id => schedules.get(id) ?? null,
    resolveExecution(id) {
      const found = exports.find(each => each.executionId === id);
      return found ? { projectId: found.projectId, owner: found.owner } : null;
    },
    overview(caller) {
      asked("overview");
      return answered({
        policy: { enabled: true, minIntervalSeconds: 60, maxSchedules: 4, maxBytes: 1, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 },
        projects: [{ projectId: PROJECT_A, name: "Alpha" }, { projectId: PROJECT_B, name: "Beta" }], targets: ["local"],
        schedules: [...schedules].map(([scheduleId, { projectId, owner, version }]) => ({ ...settings, scheduleId, projectId, version, owner: owner as never, nextAt: AT, suspended: null,
          reason: null, retention: "idle" as const, lastResult: null })),
        remainingSchedules: 4 - [...schedules.values()].filter(({ owner }) => JSON.stringify(owner) === JSON.stringify(caller)).length, busy: false,
      });
    },
    results() { asked("results"); return answered([...exports].reverse().map(each => ({ owner: each.owner, result: result(each) }))); },
    artifact(executionId) {
      asked("artifact");
      const { scheduleId, projectId } = exports.find(each => each.executionId === executionId)!;
      return answered({ executionId, scheduleId, projectId, scope: "knowledge-discussions", version: 1, dueAt: AT, data: { project: { id: projectId, name: "Alpha" },
        threads: [{ id: "thread-1", title: CONTENT, body: CONTENT, revision: 1, createdAt: AT, updatedAt: AT }], replies: [] } });
    },
    save(input, owner, commit) {
      asked("save");
      const existing = input.scheduleId === undefined ? undefined : schedules.get(input.scheduleId)!;
      if (existing && existing.version !== input.expectedVersion) throw new OperationError("conflict", "user_backup_changed");
      hooks.beforeCommit?.();
      commit();
      const scheduleId = input.scheduleId ?? uuid(1, schedules.size + 1);
      const saved = { projectId: input.projectId, owner: existing?.owner ?? owner, version: (existing?.version ?? 0) + 1 };
      schedules.set(scheduleId, saved);
      calls.push("effect");
      hooks.committed?.();
      return answered({ scheduleId, ...saved });
    },
    recoverable() { asked("recoverable"); return answered(exports.map(({ executionId }) => ({ executionId, ...recoverable }))); },
    recoveryPreview(executionId) { asked("preview"); return answered({ executionId, ...recoverable, staging: false, eligible: true, confirmation: CONFIRMATION }); },
    recoveryCleanup({ executionId }, commit) {
      asked("cleanup");
      hooks.beforeCommit?.();
      commit();
      calls.push("effect");
      hooks.committed?.();
      return answered({ executionId, bytes: 10 });
    },
  };
  const slots = { reader: { readSlot: () => null, readClaim: () => null }, now: () => world.clock.now };
  const configured = options.configured === false ? undefined : ports;
  const definitions = createUserBackupOperations(configured);
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner({ ...world.runtime({ idempotency }), resolver: new SqliteResourceResolver(directory, slots, null, configured ?? null) });

  const grant = (accountId: AccountId, role: Role, projectId = PROJECT_A) => {
    world.grants.grant({ accountId, role, scope: role === "admin" ? { kind: "installation" } : { kind: "project", projectId } });
  };
  const revoke = (accountId: AccountId, projectId: ProjectId) => {
    world.grants.grants = world.grants.grants.filter(each => each.accountId !== accountId || each.scope.kind !== "project" || each.scope.projectId !== projectId);
  };
  const caller = (name: string, kind: Kind, role: Role | null, ...projects: ProjectId[]): Caller => {
    const created = kind === "human" ? world.human(name) : world.agent(name);
    if (role) for (const projectId of projects.length ? projects : [PROJECT_A]) grant(created.id, role, projectId);
    return created;
  };
  const maintainer = (name = "mia", ...projects: ProjectId[]) => caller(name, "human", "maintainer", ...projects);
  const account = ({ id }: Caller): StoredPrincipal => ({ kind: "account", accountId: id });
  /** A stored schedule with one finished export. */
  const stored = (owner: StoredPrincipal, projectId: string = PROJECT_A) => {
    const index = schedules.size + 1, scheduleId = uuid(1, index), executionId = uuid(2, index);
    schedules.set(scheduleId, { projectId, owner, version: 1 });
    exports.push({ executionId, scheduleId, projectId, owner });
    return { scheduleId, executionId };
  };
  const call = <N extends UserBackupOperationId>(id: N, context: AuthenticationContext, input: object, key?: string) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input, { idempotencyKey: key }) as unknown as Promise<RunResult<UserBackupResult<N>>>;
  const ok = async <N extends UserBackupOperationId>(id: N, context: AuthenticationContext, input: object, key?: string) => {
    const answer = await call(id, context, input, key);
    if (!answer.ok) throw new Error(`${id}: ${JSON.stringify(answer.error)}`);
    return answer.value;
  };
  /** The three listeners' own full authority: a token, the unix socket and an open installation. */
  const full = () => {
    world.verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
    return {
      token: world.installation().context, operator: world.operator(), "token operator": world.boundary("token", "unix").mint(presented()),
      open: world.boundary("open", "mcp").mint(presented()), "open dashboard": world.boundary("open", "api").mint(presented()),
    };
  };
  /** One valid input per operation, about a stored schedule and its export. */
  const inputs = ({ scheduleId, executionId }: { scheduleId: string; executionId: string }): Record<UserBackupOperationId, object> => ({
    "user_backup.overview": {}, "user_backup.save": { ...settings, scheduleId, expectedVersion: 1 }, "user_backup.status": {}, "user_backup.artifact": { executionId },
    "user_export.recovery_list": {}, "user_export.recovery_preview": { executionId }, "user_export.recovery_cleanup": { executionId, confirmation: CONFIRMATION },
  });
  return { world, schedules, exports, calls, hooks, definitions, idempotency, grant, revoke, caller, maintainer, account, stored, runner, call, ok, full, inputs };
}
type Fixture = ReturnType<typeof fixture>;

const refusal = (category: string, reason: string, effect: PublicOperationError["effect"] = "not_started") =>
  ({ ok: false, error: { category, reason, effect } });
const DENIED = ["forbidden", "permission_denied"] as const, MASKED = ["not_found", "resource_not_found"] as const;

describe("who may export", () => {
  const callers: [Role, Kind][] = [
    ["reader", "agent"], ["reader", "human"], ["operator", "agent"], ["operator", "human"], ["maintainer", "human"],
    ["secrets", "agent"], ["secrets", "human"], ["executor", "agent"], ["admin", "human"],
  ];
  const EXPORTERS = ["maintainer human", "admin human"];

  it("a schedule, its results and its files need the export permission and the attachments on the project; nobody else owns one, an agent under no role", async () => {
    for (const [role, kind] of callers) {
      const f = fixture(), caller = f.caller(role, kind, role), name = `${role} ${kind}`, allowed = EXPORTERS.includes(name);
      // An own schedule from an earlier role: what is left of it follows the role of now.
      const { scheduleId, executionId } = f.stored(f.account(caller));
      const created = await f.call("user_backup.save", caller.context, settings), saved = await f.call("user_backup.save", caller.context, { ...settings, scheduleId, expectedVersion: 1 });
      const artifact = await f.call("user_backup.artifact", caller.context, { executionId });
      if (allowed) {
        expect(created, name).toMatchObject({ ok: true, value: { projectId: PROJECT_A, version: 1 } });
        expect(saved, name).toMatchObject({ ok: true, value: { scheduleId, version: 2 } });
        expect(artifact, name).toMatchObject({ ok: true, value: { executionId, scheduleId } });
      } else {
        for (const refused of [created, saved]) expect(refused, name).toMatchObject(refusal(...DENIED));
        expect(artifact, name).toMatchObject(refusal(...DENIED, null));
        expect(f.calls, name).toEqual([]);
      }
      const overview = await f.ok("user_backup.overview", caller.context, {}), status = await f.ok("user_backup.status", caller.context, {});
      expect(overview.schedules.map(each => each.scheduleId), name).toEqual(allowed ? [scheduleId, uuid(1, 2)] : []);
      expect(overview.projects.map(each => each.projectId), name).toEqual(role === "admin" ? [PROJECT_A, PROJECT_B] : allowed ? [PROJECT_A] : []);
      expect(overview.targets, name).toEqual(allowed ? ["local"] : []);
      expect(status, name).toEqual({ results: allowed ? [expect.objectContaining({ executionId })] : [], nextCursor: null });
    }
  });

  it("the recovery of the files is the administrator's, whatever roles a project gives", async () => {
    for (const [role, kind] of callers) {
      const f = fixture(), caller = f.caller(role, kind, role), one = f.stored({ kind: "operator" });
      for (const id of RECOVERY) {
        const answer = await f.call(id, caller.context, f.inputs(one)[id]);
        if (role === "admin") expect(answer, `${role} ${id}`).toMatchObject({ ok: true });
        else expect(answer, `${role} ${kind} ${id}`).toMatchObject(refusal(...DENIED, refusedEffect(id)));
      }
      if (role !== "admin") expect(f.calls, `${role} ${kind}`).toEqual([]);
    }
  });

  it("an administrator gets nothing of a schedule of someone else, though every file may be recovered", async () => {
    const f = fixture(), admin = f.caller("ada", "human", "admin"), one = f.stored(f.account(f.maintainer()));
    expect((await f.ok("user_backup.overview", admin.context, {})).schedules).toEqual([]);
    expect(await f.ok("user_backup.status", admin.context, {})).toEqual({ results: [], nextCursor: null });
    expect(await f.call("user_backup.artifact", admin.context, { executionId: one.executionId })).toMatchObject(refusal(...MASKED, null));
    expect(await f.call("user_backup.save", admin.context, { ...settings, scheduleId: one.scheduleId, expectedVersion: 1 })).toMatchObject(refusal(...MASKED));
    const list = await f.ok("user_export.recovery_list", admin.context, {});
    expect(list.items).toEqual([{ executionId: one.executionId, state: "succeeded", recoveryState: "publication", dueAt: AT, finishedAt: AT, bytes: 10 }]);
    expect(JSON.stringify(list)).not.toMatch(/project-a|mia|schedule/);
  });

  it("an overview names no target to who may export no project, and no last result of a project the caller has lost", async () => {
    const f = fixture(), nobody = f.caller("nel", "human", null), mia = f.maintainer("mia", PROJECT_A, PROJECT_B), { scheduleId, executionId } = f.stored(f.account(mia));
    // The schedule has left the other project, whose run is still its last one.
    const lastResult: UserExportResultDto = { executionId, scheduleId, projectId: PROJECT_B, version: 1, dueAt: AT, finishedAt: AT, state: "succeeded", reason: null, available: true };
    f.hooks.answer = raw => ({ ...raw as object, schedules: (raw as { schedules: object[] }).schedules.map(each => ({ ...each, lastResult })) });
    expect(await f.ok("user_backup.overview", nobody.context, {})).toMatchObject({ projects: [], targets: [], schedules: [] });
    expect(await f.ok("user_backup.overview", mia.context, {})).toMatchObject({ targets: ["local"], schedules: [{ scheduleId, lastResult }] });
    f.revoke(mia.id, PROJECT_B);
    expect(await f.ok("user_backup.overview", mia.context, {})).toMatchObject({ projects: [{ projectId: PROJECT_A }], targets: ["local"], schedules: [{ scheduleId, projectId: PROJECT_A, lastResult: null }] });
  });

  it("full authority uses every operation on every owner's schedule and keeps the owner", async () => {
    const f = fixture(), owner = f.account(f.maintainer());
    for (const [name, context] of Object.entries(f.full())) {
      const one = f.stored(owner), inputs = f.inputs(one);
      for (const id of ids) expect(await f.call(id, context, inputs[id]), `${name} ${id}`).toMatchObject({ ok: true });
      expect(f.schedules.get(one.scheduleId), name).toEqual({ projectId: PROJECT_A, owner, version: 2 });
      const overview = await f.ok("user_backup.overview", context, {});
      expect(overview.schedules.find(each => each.scheduleId === one.scheduleId), name).toMatchObject({ own: false, owner });
    }
  });

  it("the owner of a new schedule is the account, the installation, or the local operator beside accounts", async () => {
    const f = fixture(), mia = f.maintainer(), owners: Record<string, StoredPrincipal> = {
      token: { kind: "installation" }, "token operator": { kind: "installation" }, open: { kind: "installation" }, "open dashboard": { kind: "installation" }, operator: { kind: "operator" },
    };
    for (const [name, context] of [...Object.entries(f.full()), ["mia", mia.context] as const]) {
      const { scheduleId } = await f.ok("user_backup.save", context, settings), owner = owners[name] ?? f.account(mia);
      expect(f.schedules.get(scheduleId)?.owner, name).toEqual(owner);
      expect((await f.ok("user_backup.overview", context, {})).schedules.find(each => each.scheduleId === scheduleId), name).toMatchObject({ own: true, owner });
    }
    // An account sees its own alone: not the operator's and not the installation's.
    expect((await f.ok("user_backup.overview", mia.context, {})).schedules.map(each => each.owner)).toEqual([f.account(mia)]);
  });

  it("is not registered on the worker and offline listeners, for full authority and before the input is parsed", async () => {
    const f = fixture(), worker = f.world.agent("worker", "worker"), inputs = f.inputs(f.stored({ kind: "installation" }));
    f.grant(worker.id, "executor");
    const contexts = [f.world.installation("worker").context, worker.context, ...(["token", "open", "better-auth"] as const).map(mode => mintOfflineContext({ mode, lockHeld: () => true }))];
    for (const id of ids) {
      expect(f.definitions[id].excludedListeners, id).toEqual(["worker", "offline"]);
      for (const context of contexts) for (const input of [inputs[id], { invalid: true }]) {
        expect(await f.call(id, context, input), `${id} ${context.listener}`).toMatchObject(refusal("not_found", "operation_not_registered", refusedEffect(id)));
      }
    }
    expect(f.calls).toEqual([]);
  });
});

describe("a schedule of someone else", () => {
  it("answers exactly like a missing one, for its export, its change and its results", async () => {
    const f = fixture(), mia = f.maintainer(), max = f.maintainer("max");
    for (const owner of [f.account(max), { kind: "operator" }, { kind: "installation" }] as StoredPrincipal[]) {
      const { scheduleId, executionId } = f.stored(owner);
      const artifact = await f.call("user_backup.artifact", mia.context, { executionId: MISSING });
      expect(artifact).toMatchObject(refusal(...MASKED, null));
      expect(await f.call("user_backup.artifact", mia.context, { executionId })).toEqual(artifact);
      // The version is no hint either: a right, a stale and a future one are answered alike.
      const save = await f.call("user_backup.save", mia.context, { ...settings, scheduleId: MISSING, expectedVersion: 1 });
      expect(save).toMatchObject(refusal(...MASKED));
      for (const expectedVersion of [1, 2]) expect(await f.call("user_backup.save", mia.context, { ...settings, scheduleId, expectedVersion })).toEqual(save);
      const status = await f.call("user_backup.status", mia.context, { scheduleId: MISSING });
      expect(status).toMatchObject({ ok: true, value: { results: [], nextCursor: null } });
      expect(await f.call("user_backup.status", mia.context, { scheduleId })).toEqual(status);
      // A cursor that names a foreign result says no more than one that names nothing.
      const cursor = await f.call("user_backup.status", mia.context, { cursor: MISSING });
      expect(cursor).toMatchObject(refusal("invalid_request", "invalid_cursor", null));
      expect(await f.call("user_backup.status", mia.context, { cursor: executionId })).toEqual(cursor);
    }
    expect(f.calls.filter(name => name === "artifact" || name === "save")).toEqual([]);
  });

  it("is filtered out before the page and its cursor are made", async () => {
    const f = fixture(), mia = f.maintainer(), max = f.maintainer("max"), mine: string[] = [];
    // Newest last: foreign ones before, between and after, and one of mine in a project I may not export.
    for (const own of [false, true, false, false, true, true, false]) {
      const { executionId } = f.stored(f.account(own ? mia : max));
      if (own) mine.unshift(executionId);
    }
    f.stored(f.account(mia), PROJECT_B);
    const first = await f.ok("user_backup.status", mia.context, { limit: 2 });
    expect(first.results.map(each => each.executionId)).toEqual(mine.slice(0, 2));
    expect(first.nextCursor).toBe(mine[1]);
    // The last page says so, though more foreign results follow.
    const last = await f.ok("user_backup.status", mia.context, { limit: 2, cursor: first.nextCursor! });
    expect(last.results.map(each => each.executionId)).toEqual(mine.slice(2));
    expect(last.nextCursor).toBeNull();
    expect((await f.ok("user_backup.status", mia.context, { limit: 3 })).nextCursor).toBeNull();
    const all = await f.ok("user_backup.status", f.world.operator(), { limit: 100 });
    expect(all.results).toHaveLength(8);
    // One schedule's results are its own alone, though the account has others.
    const { scheduleId } = first.results[0]!;
    expect((await f.ok("user_backup.status", mia.context, { scheduleId })).results.map(each => each.executionId)).toEqual([mine[0]]);
  });

  it("pages the recoverable files by execution", async () => {
    const f = fixture(), admin = f.caller("ada", "human", "admin"), files = Array.from({ length: 3 }, () => f.stored({ kind: "operator" }).executionId);
    const first = await f.ok("user_export.recovery_list", admin.context, { limit: 2 });
    expect([first.items.map(item => item.executionId), first.nextCursor]).toEqual([files.slice(0, 2), files[1]]);
    expect(await f.ok("user_export.recovery_list", admin.context, { limit: 2, cursor: files[1] })).toMatchObject({ items: [{ executionId: files[2] }], nextCursor: null });
    expect(await f.call("user_export.recovery_list", admin.context, { cursor: MISSING })).toMatchObject(refusal("invalid_request", "invalid_cursor", null));
  });
});

describe("saving a schedule", () => {
  it("makes one schedule per key, and the same key returns the one it made", async () => {
    const f = fixture(), { context } = f.maintainer();
    const first = await f.call("user_backup.save", context, settings, "key-1");
    expect(first).toEqual({ ok: true, replayed: false, value: { scheduleId: uuid(1, 1), projectId: PROJECT_A, version: 1 } });
    // The vacant place is what it was: a second key makes a second schedule of the same project.
    const second = await f.call("user_backup.save", context, settings, "key-2");
    expect(second).toMatchObject({ ok: true, replayed: false, value: { scheduleId: uuid(1, 2) } });
    expect(await f.call("user_backup.save", context, settings, "key-1")).toEqual({ ...first, replayed: true });
    expect(await f.call("user_backup.save", context, settings, "key-2")).toEqual({ ...second, replayed: true });
    expect(await f.call("user_backup.save", context, { ...settings, enabled: false }, "key-1")).toMatchObject(refusal("conflict", "idempotency_conflict"));
    expect(f.schedules.size).toBe(2);
    expect(f.calls.filter(name => name === "effect")).toHaveLength(2);
  });

  it("a stale version is a conflict without an effect or a record, and the next version takes the same key", async () => {
    const f = fixture(), mia = f.maintainer(), { scheduleId } = f.stored(f.account(mia)), save = (expectedVersion: number) => f.call("user_backup.save", mia.context, { ...settings, scheduleId, expectedVersion }, "key-1");
    f.schedules.set(scheduleId, { ...f.schedules.get(scheduleId)!, version: 3 });
    for (const stale of [1, 2, 4]) expect(await save(stale), `${stale}`).toMatchObject(refusal("conflict", "user_backup_changed"));
    expect(f.schedules.get(scheduleId)).toMatchObject({ version: 3 });
    expect(f.idempotency.entries.size).toBe(0);
    expect(await save(3)).toMatchObject({ ok: true, value: { scheduleId, version: 4 } });
    // A later change stands between the receipt and its replay.
    expect(await save(3)).toMatchObject({ ok: true, replayed: true, value: { version: 4 } });
    await f.ok("user_backup.save", mia.context, { ...settings, scheduleId, expectedVersion: 4 });
    expect(await save(3)).toMatchObject(refusal("conflict", "resource_changed"));
  });

  it("moves a schedule only for an account that may export both projects, and answers a replay by the grants of now", async () => {
    const move = (f: Fixture, caller: Caller, scheduleId: string) => f.call("user_backup.save", caller.context, { ...settings, projectId: PROJECT_B, scheduleId, expectedVersion: 1 }, "key-1");
    for (const [name, projects] of [["the old project alone", [PROJECT_A]], ["the new project alone", [PROJECT_B]]] as const) {
      const f = fixture(), mia = f.maintainer("mia", ...projects), { scheduleId } = f.stored(f.account(mia));
      expect(await move(f, mia, scheduleId), name).toMatchObject(refusal(...MASKED));
      // Reading the other project turns the mask into a denial, not into a move.
      f.grant(mia.id, "operator", projects[0] === PROJECT_A ? PROJECT_B : PROJECT_A);
      expect(await move(f, mia, scheduleId), name).toMatchObject(refusal(...DENIED));
      expect(f.calls, name).toEqual([]);
    }
    for (const lost of [PROJECT_A, PROJECT_B]) {
      const f = fixture(), mia = f.maintainer("mia", PROJECT_A, PROJECT_B), { scheduleId } = f.stored(f.account(mia));
      const moved = await move(f, mia, scheduleId);
      expect(moved, lost).toEqual({ ok: true, replayed: false, value: { scheduleId, projectId: PROJECT_B, version: 2 } });
      expect(f.schedules.get(scheduleId), lost).toEqual({ projectId: PROJECT_B, owner: f.account(mia), version: 2 });
      expect(await move(f, mia, scheduleId), lost).toEqual({ ...moved, replayed: true });
      f.revoke(mia.id, lost);
      expect(await move(f, mia, scheduleId), lost).toMatchObject(refusal(...MASKED));
      f.grant(mia.id, "reader", lost);
      expect(await move(f, mia, scheduleId), lost).toMatchObject(refusal(...DENIED));
      f.grant(mia.id, "maintainer", lost);
      expect(await move(f, mia, scheduleId), lost).toEqual({ ...moved, replayed: true });
      expect(f.calls.filter(name => name === "effect"), lost).toHaveLength(1);
    }
  });

  it("does not start when the grant or the credential is lost, or the schedule changes hands, before the effect", async () => {
    for (const change of ["grant", "credential", "owner"] as const) {
      const f = fixture(), mia = f.world.human("mia");
      f.grant(mia.id, "maintainer");
      const { scheduleId } = f.stored(f.account(mia));
      // The second admission is the one the effect would run in.
      f.world.admission.onAdmit = event => {
        if (event.n !== 2) return;
        if (change === "grant") { f.revoke(mia.id, PROJECT_A); f.grant(mia.id, "operator"); }
        else if (change === "credential") f.world.verifier.revoke("provider_session", mia.credentialId);
        else f.schedules.set(scheduleId, { ...f.schedules.get(scheduleId)!, owner: { kind: "operator" } });
      };
      expect(await f.call("user_backup.save", mia.context, { ...settings, scheduleId, expectedVersion: 1 }, "key-1"), change).toMatchObject(change === "grant" ? refusal(...DENIED)
        : change === "credential" ? refusal("unauthenticated", "credential_no_longer_valid") : refusal(...MASKED));
      expect(f.calls, change).toEqual([]);
      expect(f.idempotency.entries.size, change).toBe(0);
    }
  });
});

describe("writes", () => {
  const writer = (f: Fixture, id: (typeof userBackupMutationIds)[number]) => id === "user_backup.save" ? f.maintainer() : f.caller("ada", "human", "admin");

  it.each(userBackupMutationIds)("%s commits before it writes, once per key, and retains nothing of the content or its place", async id => {
    const f = fixture(), caller = writer(f, id), input = f.inputs(f.stored(f.account(caller)))[id], states: string[][] = [];
    f.hooks.beforeCommit = () => { states.push(f.idempotency.states()); };
    f.hooks.committed = () => { states.push(f.idempotency.states()); };
    const first = await f.call(id, caller.context, input, "key-1");
    expect(first).toMatchObject({ ok: true, replayed: false });
    expect(states).toEqual([["reserved"], ["started"]]);
    expect(await f.call(id, caller.context, input, "key-1")).toEqual({ ...first, replayed: true });
    expect(f.calls.filter(name => name === "effect")).toHaveLength(1);
    const [record] = [...f.idempotency.entries.values()];
    expect(record.fingerprint).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
    expect(Object.keys(record.result as object).sort()).toEqual(id === "user_backup.save" ? ["projectId", "scheduleId", "version"] : ["bytes", "executionId"]);
  });

  it.each(userBackupMutationIds)("%s reports a refusal before the commit as not started and a failure after it as unknown", async id => {
    const before = fixture(), one = writer(before, id);
    before.hooks.beforeCommit = () => { throw new OperationError("busy", "user_backups_busy"); };
    expect(await before.call(id, one.context, before.inputs(before.stored(before.account(one)))[id], "key-1")).toMatchObject(refusal("busy", "user_backups_busy"));
    expect(before.idempotency.entries.size).toBe(0);

    const after = fixture(), two = writer(after, id), input = after.inputs(after.stored(after.account(two)))[id];
    after.hooks.committed = () => { throw new Error(`EACCES ${HOST_PATH} ${CONTENT}`); };
    const failed = await after.call(id, two.context, input, "key-1");
    expect(failed).toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    expect(JSON.stringify([failed, ...after.idempotency.entries])).not.toMatch(/secret|FAKE/);
    expect(await after.call(id, two.context, input, "key-1")).toMatchObject(refusal("outcome_unknown", "previous_attempt_outcome_unknown", "unknown"));
    expect(after.calls.filter(name => name === "effect")).toHaveLength(1);
  });

  it.each(userBackupMutationIds)("%s is delivered through mutationRelease, first and as a replay", async id => {
    const f = fixture(), caller = writer(f, id), input = f.inputs(f.stored(f.account(caller)))[id];
    for (let attempt = 0; attempt < 2; attempt++) {
      const { options, writes } = recordingDelivery<object>(f.world, { idempotencyKey: "key-1" });
      expect(await f.runner.mutationRelease(f.definitions[id] as unknown as MutationOperation<unknown, unknown, object>, caller.context, input, options)).toEqual({ status: "committed" });
      expect(writes).toMatchObject([{ kind: "commit", admitted: true }]);
    }
    expect(f.calls.filter(name => name === "effect")).toHaveLength(1);
  });
});

describe("input", () => {
  it("is refused with one reason and never repeated: no owner, path or credential is an input", async () => {
    const f = fixture(), context = f.world.installation().context, inputs = f.inputs(f.stored({ kind: "installation" }));
    for (const id of ids) {
      for (const extra of [{ owner: { kind: "operator" } }, { ownerId: "FAKE" }, { directory: "/FAKE" }, { idempotencyKey: "FAKE" }, { version: 0 }]) {
        const result = await f.call(id, context, { ...inputs[id], ...extra });
        expect(result, id).toMatchObject(refusal("invalid_request", "invalid_user_backup_input", refusedEffect(id)));
        expect(JSON.stringify(result), id).not.toContain("FAKE");
      }
    }
    for (const input of [{ ...settings, scheduleId: uuid(1, 1) }, { ...settings, expectedVersion: 1 }, { ...settings, targetId: "../FAKE" }, { ...settings, intervalSeconds: 59 }, { ...settings, scope: "sqlite" }]) {
      expect(await f.call("user_backup.save", context, input)).toMatchObject(refusal("invalid_request", "invalid_user_backup_input"));
    }
    expect(f.calls).toEqual([]);
  });

  it("is answered as unavailable without export schedules, before any effect", async () => {
    const f = fixture({ configured: false }), { token } = f.full(), inputs = f.inputs({ scheduleId: uuid(1, 1), executionId: uuid(2, 1) });
    for (const id of ids) expect(await f.call(id, token, inputs[id]), id).toMatchObject(refusal("unavailable", "user_backups_unavailable", refusedEffect(id)));
    expect(await f.call("user_backup.save", token, settings)).toMatchObject(refusal("unavailable", "user_backups_unavailable"));
  });
});

describe("answers the exports must not give", () => {
  const change = (fields: object) => (raw: unknown) => ({ ...raw as object, ...fields });
  const first = (fields: object) => (raw: unknown) => (raw as object[]).map((item, index) => index ? item : { ...item, ...fields });
  const wrong: { [N in UserBackupOperationId]: [string, (raw: unknown) => unknown][] } = {
    "user_backup.overview": [["a path of a target", change({ targets: [HOST_PATH] })], ["a credential", change({ token: CONTENT })],
      ["a schedule with content", raw => ({ ...raw as object, schedules: (raw as { schedules: object[] }).schedules.map(schedule => ({ ...schedule, content: CONTENT })) })]],
    "user_backup.save": [["another schedule", change({ scheduleId: MISSING })], ["another project", change({ projectId: PROJECT_B })], ["another version", change({ version: 7 })],
      ["another owner", change({ owner: { kind: "operator" } })], ["no owner", change({ owner: null })], ["a path", change({ destination: HOST_PATH })]],
    "user_backup.status": [["a path", raw => (raw as { owner: object; result: object }[]).map(({ owner, result }) => ({ owner, result: { ...result, destination: HOST_PATH } }))]],
    "user_backup.artifact": [["another export", change({ executionId: MISSING })], ["another project", change({ projectId: PROJECT_B })],
      ["the content of another project", raw => ({ ...raw as object, data: { ...(raw as { data: object }).data, project: { id: PROJECT_B, name: "Beta" } } })], ["a path", change({ destination: HOST_PATH })]],
    "user_export.recovery_list": [["a project", first({ projectId: PROJECT_A })], ["a path", first({ destination: HOST_PATH })]],
    "user_export.recovery_preview": [["another export", change({ executionId: MISSING })], ["content", change({ data: CONTENT })], ["a path", change({ destination: HOST_PATH })]],
    "user_export.recovery_cleanup": [["another export", change({ executionId: MISSING })], ["a path", change({ destination: HOST_PATH })]],
  };

  it.each(ids)("%s refuses every one of them as an internal failure and releases nothing of it", async id => {
    for (const [name, answer] of [...wrong[id], ["a promise", (raw: unknown) => Promise.resolve(raw)] as const]) {
      const f = fixture(), context = f.world.installation().context, input = f.inputs(f.stored({ kind: "installation" }))[id];
      f.hooks.answer = answer;
      const result = await f.call(id, context, input, refusedEffect(id) ? "key-1" : undefined);
      // The runner itself refuses the promise of a file, before the operation reads it.
      const reason = name !== "a promise" ? "invalid_user_backup_result" : id === "user_backup.artifact" ? "read_not_synchronous" : "user_backups_not_synchronous";
      // A write had passed its commit point, so its internal failure is an unknown outcome.
      expect(result, name).toMatchObject(refusedEffect(id) ? refusal("outcome_unknown", reason, "unknown") : refusal("internal", reason, null));
      expect(JSON.stringify([result, ...f.idempotency.entries]), name).not.toMatch(/FAKE|secret/);
    }
  });

  it("user_backup.save refuses a new schedule in another project, at another version or for another owner", async () => {
    for (const [name, fields] of [["project", { projectId: PROJECT_B }], ["version", { version: 2 }], ["owner", { owner: { kind: "operator" } }]] as const) {
      const f = fixture(), mia = f.maintainer();
      f.hooks.answer = change(fields);
      expect(await f.call("user_backup.save", mia.context, settings, "key-1"), name).toMatchObject(refusal("outcome_unknown", "invalid_user_backup_result", "unknown"));
      expect(f.idempotency.states(), name).toEqual(["unknown"]);
    }
  });
});

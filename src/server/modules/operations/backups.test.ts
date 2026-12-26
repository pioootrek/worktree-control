import { describe, expect, it } from "vitest";
import { backupMutationIds, backupOperationIds, RESTORE_CONFIRMATION, type BackupOperationId } from "@/shared/contracts/backup-operations";
import type { BackupResult } from "@/shared/contracts/backup-results";
import { BACKUP_VERIFICATION_EXTENSION_MS } from "@/server/transports/runtime-limits";
import { roleDefinitions, type AccountId, type PublicOperationError, type Role } from "@/shared/contracts/operations";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import type { BackupOperationPorts, BackupRequestIdentity } from "./backup-ports";
import { BACKUP_PREVIEW_MS, createBackupOperations } from "./backups";
import { OperationError } from "./errors";
import type { MutationOperation, Operation, QueryOperation } from "./operation";
import { createWorld, MemoryIdempotency, P, presented } from "./operations-fixture";
import type { StoredPrincipal } from "./requirements";
import { OperationRunner, type RunResult } from "./runner";
import { recordingDelivery } from "./runner-fixture";

/**
 * D3-11: the ten installation backup definitions through the real runner and
 * decision, over fake copies and requests. The real backups, their records
 * and every transport are covered by `backups-transports.test.ts`.
 */
const AT = "2026-12-26T10:00:00.000Z", HOST_PATH = "/secret/copies";
const uuid = (family: number, index: number) => `${String(family).repeat(8)}-0000-4000-8000-${String(index).padStart(12, "0")}`;
const COPY = `backup-${uuid(1, 1)}`, OTHER = `backup-${uuid(1, 2)}`, MISSING = uuid(9, 9), DIGEST = "a".repeat(64);

const ids = backupOperationIds;
const isMutation = (id: BackupOperationId) => backupMutationIds.some(mutation => mutation === id);
const refusedEffect = (id: BackupOperationId) => isMutation(id) ? "not_started" : null;
const REBIND = "backup.remote_rebind";
/** What a listener serves; the rebind is offline alone. */
const served = ids.filter(id => id !== REBIND);
const OFFLINE: readonly BackupOperationId[] = ["backup.create", "backup.restore", REBIND];

interface Request { kind: "create" | "restore"; owner: StoredPrincipal; key: string; operationId: string; backupId: string | null; local: boolean }
interface Caller { id: AccountId; context: AuthenticationContext }

function fixture(options: { configured?: boolean; queryDeadlineMs?: number } = {}) {
  const world = createWorld();
  /** What the ports did, in order. */
  const calls: string[] = [], requests: Request[] = [], locals: Array<[string, boolean]> = [];
  const hooks: { beforeCommit?: () => void; committed?: () => void; answer?: (raw: unknown) => unknown; verifying?: () => Promise<void> } = {};
  const asked = (name: string, admitted = true) => { expect(world.admission.admitted, name).toBe(admitted); calls.push(name); };
  // The hook stands for an adapter that breaks its contract.
  const answered = <T>(raw: T): T => (hooks.answer ? hooks.answer(raw) : raw) as T;
  const job = ({ operationId, backupId }: Request) => ({ operationId, backupId: backupId!, state: "queued" as const, createdAt: AT, finishedAt: null, error: null });
  const restoreJob = ({ operationId, backupId }: Request) => ({ operationId, backupId, state: "requested" as const, createdAt: AT });
  const same = (left: StoredPrincipal, right: StoredPrincipal) => JSON.stringify(left) === JSON.stringify(right);
  const known = (kind: Request["kind"], { owner, key }: BackupRequestIdentity) => requests.find(each => each.kind === kind && each.key === key && same(each.owner, owner));
  const record = (kind: Request["kind"], { owner, key, local }: BackupRequestIdentity, backupId: string | null): Request => {
    const request = { kind, owner, key, local, backupId, operationId: uuid(kind === "create" ? 2 : 3, requests.length + 1) };
    requests.push(request); calls.push("effect");
    return request;
  };
  const copy = (id: string) => ({ id, createdAt: AT, sizeBytes: 10, compatibility: "supported" as const, verification: "verified" as const, protected: true });
  const written = <T>(raw: T): T => { hooks.committed?.(); return answered(raw); };
  const transfer = (name: string, backupId: string, retryGeneration: number, local: boolean, commit: () => void) => {
    asked(name); locals.push([name, local]); hooks.beforeCommit?.(); commit(); calls.push("effect");
    return written({ backupId, state: "pending" as const, retryGeneration });
  };
  const ports: BackupOperationPorts = {
    overview() {
      asked("overview");
      return answered({
        policy: { destinations: [{ id: "default" }], intervalSeconds: 3600, retainCount: 1, retainDays: 1, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, networkActions: [] },
        schedule: { nextAt: AT, lastOperation: null, error: null, retention: "idle" as const }, copies: [copy(COPY)], operations: [],
      });
    },
    create(_input, request, commit) {
      asked("create"); locals.push(["create", request.local]);
      hooks.beforeCommit?.();
      commit();
      return written(job(known("create", request) ?? record("create", request, `backup-${uuid(1, 10 + requests.length)}`)));
    },
    async preview(backupId) {
      asked("preview", false);
      await hooks.verifying?.();
      return answered({ backup: copy(backupId), scope: "entire-installation" as const, applicationVersion: "1.0.0", schemaVersion: 62, attachments: 0,
        invalidatesCredentials: true as const, stopsManagedProcessesAndTests: true as const, needsOperatorOnHost: true as const });
    },
    async restore({ backupId }, request, commit) {
      asked("restore", false); locals.push(["restore", request.local]);
      await hooks.verifying?.();
      hooks.beforeCommit?.();
      await commit();
      return written(restoreJob(known("restore", request) ?? record("restore", request, backupId ?? null)));
    },
    status(wanted) {
      asked("status");
      const found = requests.find(each => "owner" in wanted ? each.kind === wanted.request && each.key === wanted.key && same(each.owner, wanted.owner) : each.operationId === wanted.operationId);
      if (!found) throw new OperationError("not_found", "backup_not_found");
      return answered(found.kind === "create" ? { kind: "create" as const, ...job(found) } : { kind: "restore" as const, ...restoreJob(found) });
    },
    monitor() {
      asked("monitor");
      return answered({ format: 1 as const, observedAt: AT, scheduleEnabled: true, maintenance: false, local: { dataAt: AT, lastAttempt: null, error: null },
        remote: { enabled: false, dataAt: null, confirmedAt: null, pending: 0, error: null } });
    },
    remoteStatus() {
      asked("remote_status");
      return answered({ enabled: true, pending: 0, error: null, lastConfirmed: null, recovery: "not-measured" as const, destinationId: DIGEST, rebindGeneration: 0, archives: [], transfers: [] });
    },
    remoteReupload: ({ backupId }, local, commit) => transfer("reupload", backupId, 0, local, commit),
    remoteRetry: ({ backupId, generation }, local, commit) => transfer("retry", backupId, generation, local, commit),
    async remoteRebind({ generation }, commit) {
      asked("rebind", false); hooks.beforeCommit?.(); await commit(); calls.push("effect");
      return written({ destinationId: DIGEST, generation, archivedRepositories: 1, newTargetInitiallyProtected: false as const });
    },
  };
  const definitions = createBackupOperations(options.configured === false ? undefined : ports);
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner(world.runtime({ idempotency, queryDeadlineMs: options.queryDeadlineMs }));

  const grant = (accountId: AccountId, role: Role) => {
    world.grants.grant({ accountId, role, scope: role === "admin" ? { kind: "installation" } : { kind: "project", projectId: P("project-a") } });
  };
  const caller = (name: string, kind: "human" | "agent", role: Role | null): Caller & { credentialId: string } => {
    const created = kind === "human" ? world.human(name) : world.agent(name);
    if (role) grant(created.id, role);
    return created;
  };
  const admin = (name = "ada") => caller(name, "human", "admin");
  const call = <N extends BackupOperationId>(id: N, context: AuthenticationContext, input: object, key?: string) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input, { idempotencyKey: key }) as unknown as Promise<RunResult<BackupResult<N>>>;
  const ok = async <N extends BackupOperationId>(id: N, context: AuthenticationContext, input: object, key?: string) => {
    const answer = await call(id, context, input, key);
    if (!answer.ok) throw new Error(`${id}: ${JSON.stringify(answer.error)}`);
    return answer.value;
  };
  const offline = (mode: "open" | "token" | "better-auth" = "better-auth", held = () => true) => mintOfflineContext({ mode, lockHeld: held });
  /** Full authority of the network listeners, which is not the local operator. */
  const network = () => {
    world.verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
    return { token: world.installation().context, "token api": world.installation("api").context, open: world.boundary("open", "mcp").mint(presented()), "open dashboard": world.boundary("open", "api").mint(presented()) };
  };
  return { world, calls, requests, locals, hooks, definitions, idempotency, runner, grant, caller, admin, call, ok, offline, network, effects: () => calls.filter(name => name === "effect").length };
}

/** One valid input per operation. */
const inputs: Record<BackupOperationId, object> = {
  "backup.overview": {}, "backup.create": {}, "backup.preview": { backupId: COPY }, "backup.restore": { backupId: COPY, confirmation: RESTORE_CONFIRMATION },
  "backup.status": { operationId: uuid(2, 1) }, "backup.monitor": {}, "backup.remote_status": {}, "backup.remote_reupload": { backupId: COPY },
  "backup.remote_retry": { backupId: COPY, generation: 1 }, "backup.remote_rebind": { from: DIGEST, targetConfigPath: `${HOST_PATH}/restic.json`, generation: 1 },
};
const refusal = (category: string, reason: string, effect: PublicOperationError["effect"] = "not_started") => ({ ok: false, error: { category, reason, effect } });
const DENIED = ["forbidden", "permission_denied"] as const;

describe("who may manage the installation backups", () => {
  it("every operation needs the installation's backups:manage: no project role, no agent and no account without it reaches a port", async () => {
    const callers: [Role | null, "human" | "agent"][] = [
      [null, "human"], [null, "agent"], ["reader", "human"], ["reader", "agent"], ["operator", "human"], ["operator", "agent"], ["maintainer", "human"], ["secrets", "human"], ["secrets", "agent"], ["executor", "agent"],
      // The role table gives the administrator's role to people alone, so a stored grant of an agent counts for nothing.
      ["admin", "agent"],
    ];
    for (const [role, kind] of callers) {
      const f = fixture(), { context } = f.caller("someone", kind, role);
      for (const id of served) expect(await f.call(id, context, inputs[id]), `${kind} ${role} ${id}`).toMatchObject(refusal(...DENIED, refusedEffect(id)));
      expect(f.calls, `${kind} ${role}`).toEqual([]); expect(f.idempotency.entries.size).toBe(0);
    }
    for (const id of ids) expect(fixture().definitions[id].requirement, id).toEqual({ require: { kind: "installation", permission: "backups:manage" } });
  });

  it("the role table gives backups:manage to the administrator alone", () => {
    expect(Object.entries(roleDefinitions).filter(([, role]) => (role.permissions as readonly string[]).includes("backups:manage")).map(([name, { scope, recipient }]) => [name, scope, recipient]))
      .toEqual([["admin", "installation", "human"]]);
  });

  it("an administrator, the installation on every network listener and the local operator use every served operation", async () => {
    const f = fixture(), contexts = { admin: f.admin().context, operator: f.world.operator(), ...f.network() };
    for (const [name, context] of Object.entries(contexts)) {
      const { operationId } = await f.ok("backup.create", context, {});
      for (const id of served) expect(await f.call(id, context, id === "backup.status" ? { operationId } : inputs[id]), `${name} ${id}`).toMatchObject({ ok: true });
    }
  });

  it("records who asked by the durable principal, and says to the port whether it is the local operator", async () => {
    const f = fixture(), ada = f.admin(), { token, open } = f.network();
    const contexts: [string, AuthenticationContext, StoredPrincipal, boolean][] = [
      ["admin", ada.context, { kind: "account", accountId: ada.id }, false], ["token", token, { kind: "installation" }, false], ["open", open, { kind: "installation" }, false],
      ["operator", f.world.operator(), { kind: "operator" }, true], ["token operator", f.world.boundary("token", "unix").mint(presented()), { kind: "installation" }, true],
    ];
    for (const [name, context, owner, local] of contexts) {
      f.requests.length = 0; f.locals.length = 0;
      for (const id of ["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry"] as const) await f.ok(id, context, inputs[id], `${name.replace(" ", "-")}-1`);
      expect(f.requests.map(request => [request.kind, request.owner, request.key]), name).toEqual([["create", owner, `${name.replace(" ", "-")}-1`], ["restore", owner, `${name.replace(" ", "-")}-1`]]);
      expect(f.locals, name).toEqual([["create", local], ["restore", local], ["reupload", local], ["retry", local]]);
      expect(JSON.stringify(f.requests.map(request => request.owner)), name).not.toMatch(/wsi|token|provider|session|credential/);
    }
    // Without a key each request gets one of its own, so nothing is ever taken for a repetition.
    f.requests.length = 0;
    for (let index = 0; index < 2; index++) await f.ok("backup.create", ada.context, {});
    expect(new Set(f.requests.map(request => request.key)).size).toBe(2);
  });
});

describe("where the operations are served", () => {
  it("excludes the worker everywhere, the offline command from what needs a controller, and every listener from the rebind", async () => {
    const f = fixture(), worker = f.world.agent("worker", "worker");
    f.grant(worker.id, "executor");
    for (const id of ids) {
      expect([...f.definitions[id].excludedListeners ?? []].sort(), id).toEqual(id === REBIND ? ["api", "mcp", "unix", "worker"] : OFFLINE.includes(id) ? ["worker"] : ["offline", "worker"]);
    }
    const absent = async (id: BackupOperationId, contexts: AuthenticationContext[]) => {
      // Before the input is parsed, so an absent operation answers the same whatever it is asked.
      for (const context of contexts) for (const input of [inputs[id], { invalid: true }]) {
        expect(await f.call(id, context, input), `${id} ${context.listener}`).toMatchObject(refusal("not_found", "operation_not_registered", refusedEffect(id)));
      }
    };
    for (const id of ids) await absent(id, [f.world.installation("worker").context, worker.context]);
    for (const id of ids.filter(each => !OFFLINE.includes(each))) await absent(id, (["token", "open", "better-auth"] as const).map(mode => f.offline(mode)));
    await absent(REBIND, [...Object.values(f.network()), f.world.operator(), f.admin().context]);
    expect(f.calls).toEqual([]);
  });

  it("offline, the operator that holds the lock makes, restores and rebinds; without the lock nothing runs", async () => {
    const f = fixture();
    for (const id of OFFLINE) expect(await f.call(id, f.offline(), inputs[id]), id).toMatchObject({ ok: true });
    expect(f.locals).toEqual([["create", true], ["restore", true]]);
    expect(f.requests.map(({ owner }) => owner)).toEqual([{ kind: "operator" }, { kind: "operator" }]);
    f.calls.length = 0;
    expect(() => f.offline("better-auth", () => false)).toThrow("offline_lock_not_held");
    for (const id of OFFLINE) {
      let held = true;
      const context = f.offline("better-auth", () => held); held = false;
      expect(await f.call(id, context, inputs[id]), id).toMatchObject({ ok: false, error: { effect: "not_started" } });
    }
    expect(f.calls).toEqual([]);
    // Lost while the copy is checked: the decision at the commit point refuses it.
    for (const id of ["backup.restore", REBIND] as const) {
      let held = true;
      f.hooks.beforeCommit = () => { held = false; };
      expect(await f.call(id, f.offline("better-auth", () => held), inputs[id]), id).toMatchObject({ ok: false, error: { effect: "not_started" } });
    }
    expect(f.effects()).toBe(0);
  });

  it("answers as unavailable without backups, before any effect", async () => {
    const f = fixture({ configured: false }), { token } = f.network();
    for (const id of served) expect(await f.call(id, token, inputs[id]), id).toMatchObject(refusal("unavailable", "backups_unavailable", refusedEffect(id)));
    expect(await f.call(REBIND, f.offline(), inputs[REBIND])).toMatchObject(refusal("unavailable", "backups_unavailable"));
  });
});

describe("a host path", () => {
  it("is refused to every network caller before a port runs or anything is recorded, the installation token included", async () => {
    const f = fixture();
    for (const [name, context] of Object.entries({ admin: f.admin().context, ...f.network() })) {
      for (const [id, input] of [["backup.create", { path: HOST_PATH }], ["backup.restore", { path: HOST_PATH, confirmation: RESTORE_CONFIRMATION }]] as const) {
        const refused = await f.call(id, context, input, "key-1");
        expect(refused, `${name} ${id}`).toMatchObject(refusal("forbidden", "backup_path_not_permitted"));
        expect(JSON.stringify(refused)).not.toContain("secret");
      }
    }
    expect(f.calls).toEqual([]); expect(f.idempotency.entries.size).toBe(0);
  });

  it("reaches the port from the operator, on the socket and offline", async () => {
    for (const context of [(f: ReturnType<typeof fixture>) => f.world.operator(), (f: ReturnType<typeof fixture>) => f.offline()]) {
      const f = fixture();
      expect(await f.ok("backup.create", context(f), { path: HOST_PATH })).toMatchObject({ state: "queued" });
      expect(await f.ok("backup.restore", context(f), { path: HOST_PATH, confirmation: RESTORE_CONFIRMATION })).toMatchObject({ backupId: null });
    }
  });
});

describe("one request per key", () => {
  const repeated = ["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry"] as const;
  const another = { "backup.create": { destinationId: "default" }, "backup.restore": { backupId: OTHER, confirmation: RESTORE_CONFIRMATION }, "backup.remote_reupload": { backupId: OTHER }, "backup.remote_retry": { backupId: COPY, generation: 2 } };

  it.each(repeated)("%s commits before it writes, answers a replay with the first result and refuses another input", async id => {
    const f = fixture(), { context } = f.admin(), states: string[][] = [];
    f.hooks.beforeCommit = () => { states.push(f.idempotency.states()); };
    f.hooks.committed = () => { states.push(f.idempotency.states()); };
    const first = await f.call(id, context, inputs[id], "key-1");
    expect(first).toMatchObject({ ok: true, replayed: false });
    expect(states).toEqual([["reserved"], ["started"]]);
    expect(await f.call(id, context, inputs[id], "key-1")).toEqual({ ...first, replayed: true });
    expect(await f.call(id, context, another[id], "key-1")).toMatchObject(refusal("conflict", "idempotency_conflict"));
    expect(f.effects()).toBe(1);
    // Another caller's key of the same name is that caller's own request.
    expect(await f.call(id, f.world.operator(), inputs[id], "key-1")).toMatchObject({ ok: true, replayed: false });
    const [record] = [...f.idempotency.entries.values()];
    expect(record!.fingerprint).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
    // A whole word: a random ID can hold the three letters.
    expect(JSON.stringify([...f.idempotency.entries.values()])).not.toMatch(/secret|\bada\b|key-1/);
  });

  it.each(repeated)("%s reports a refusal before the commit as not started and a failure after it as unknown", async id => {
    const before = fixture(), one = before.admin();
    before.hooks.beforeCommit = () => { throw new OperationError("busy", "backup_busy"); };
    expect(await before.call(id, one.context, inputs[id], "key-1")).toMatchObject(refusal("busy", "backup_busy"));
    expect(before.idempotency.entries.size).toBe(0); expect(before.effects()).toBe(0);

    const after = fixture(), two = after.admin();
    after.hooks.committed = () => { throw new Error(`EACCES ${HOST_PATH}`); };
    const failed = await after.call(id, two.context, inputs[id], "key-1");
    expect(failed).toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    expect(JSON.stringify([failed, ...after.idempotency.entries.values()])).not.toContain("secret");
    expect(await after.call(id, two.context, inputs[id], "key-1")).toMatchObject(refusal("outcome_unknown", "previous_attempt_outcome_unknown", "unknown"));
    expect(after.effects()).toBe(1);
  });

  it("after a lost answer, status by the same key says what the request became", async () => {
    for (const [id, request] of [["backup.create", "create"], ["backup.restore", "restore"]] as const) {
      const f = fixture(), { context } = f.admin();
      f.hooks.committed = () => { throw new Error("lost"); };
      expect(await f.call(id, context, inputs[id], "key-1")).toMatchObject({ ok: false, error: { effect: "unknown" } });
      const byKey = await f.ok("backup.status", context, { idempotencyKey: "key-1", request });
      expect(byKey).toMatchObject({ kind: request, operationId: f.requests[0]!.operationId });
      expect(await f.ok("backup.status", context, { operationId: byKey.operationId })).toEqual(byKey);
    }
  });

  it("status answers another caller's key exactly like a missing one", async () => {
    const f = fixture(), ada = f.admin(), bob = f.admin("bob");
    await f.ok("backup.create", ada.context, {}, "key-1");
    const missing = await f.call("backup.status", bob.context, { idempotencyKey: "key-2", request: "create" });
    expect(missing).toMatchObject(refusal("not_found", "backup_not_found", null));
    for (const input of [{ idempotencyKey: "key-1", request: "create" }, { operationId: MISSING }]) expect(await f.call("backup.status", bob.context, input)).toEqual(missing);
    // The key names one kind of request.
    expect(await f.call("backup.status", ada.context, { idempotencyKey: "key-1", request: "restore" })).toEqual(missing);
  });
});

describe("authority at the commit point and at the answer", () => {
  const lose = { grant: (f: ReturnType<typeof fixture>, { id }: { id: AccountId }) => { f.world.grants.revokeAll(id); }, account: (f: ReturnType<typeof fixture>, { credentialId }: { credentialId: string }) => { f.world.verifier.revoke("provider_session", credentialId); } };
  const lost = { grant: DENIED, account: ["unauthenticated", "credential_no_longer_valid"] } as const;

  it.each(["grant", "account"] as const)("a lost %s before the commit point leaves no request, also after the long check of a restore", async change => {
    for (const id of ["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry"] as const) {
      const f = fixture(), ada = f.admin();
      if (id === "backup.restore") f.hooks.verifying = async () => { lose[change](f, ada); };
      else f.world.admission.onAdmit = event => { if (event.n === 2) lose[change](f, ada); };
      expect(await f.call(id, ada.context, inputs[id], "key-1"), id).toMatchObject(refusal(lost[change][0], lost[change][1]));
      expect(f.effects(), id).toBe(0); expect(f.requests, id).toEqual([]); expect(f.idempotency.entries.size, id).toBe(0);
    }
  });

  it.each(["grant", "account"] as const)("a lost %s between the commit and the answer withholds the result and says that it was committed", async change => {
    for (const id of ["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry"] as const) {
      const f = fixture(), ada = f.admin();
      f.hooks.committed = () => { lose[change](f, ada); };
      const { options, writes } = recordingDelivery<object>(f.world, { idempotencyKey: "key-1" });
      await f.runner.mutationRelease(f.definitions[id] as unknown as MutationOperation<unknown, unknown, object>, ada.context, inputs[id], options);
      expect(writes, id).toMatchObject([{ kind: "refuse", admitted: true, value: { category: lost[change][0], reason: lost[change][1], effect: "committed" } }]);
      expect(f.effects(), id).toBe(1); expect(f.idempotency.states(), id).toEqual(["completed"]);
      expect(JSON.stringify(writes), id).not.toContain(f.requests[0]?.operationId ?? "backup-");
    }
  });

  it("a preview whose caller loses the permission meanwhile releases nothing", async () => {
    const f = fixture(), ada = f.admin();
    f.hooks.verifying = async () => { f.world.grants.revokeAll(ada.id); };
    expect(await f.call("backup.preview", ada.context, inputs["backup.preview"])).toMatchObject(refusal(...DENIED, null));
  });

  it.each(["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry"] as const)("%s is delivered inside an admitted phase, first and as a replay", async id => {
    const f = fixture(), { context } = f.admin();
    for (let attempt = 0; attempt < 2; attempt++) {
      const { options, writes } = recordingDelivery<object>(f.world, { idempotencyKey: "key-1" });
      expect(await f.runner.mutationRelease(f.definitions[id] as unknown as MutationOperation<unknown, unknown, object>, context, inputs[id], options)).toEqual({ status: "committed" });
      expect(writes).toMatchObject([{ kind: "commit", admitted: true }]);
    }
    expect(f.effects()).toBe(1);
  });
});

describe("the preview", () => {
  it("persists nothing, takes no key and leaves the admission to others while it checks", async () => {
    const f = fixture(), { context } = f.admin();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.hooks.verifying = () => gate;
    const pending = f.call("backup.preview", context, inputs["backup.preview"]);
    while (!f.calls.includes("preview")) await new Promise(resolve => setTimeout(resolve, 0));
    expect(await f.ok("backup.monitor", context, {})).toMatchObject({ format: 1 });
    release();
    expect(await pending).toMatchObject({ ok: true, value: { backup: { id: COPY } } });
    expect(f.idempotency.calls).toEqual([]); expect(f.requests).toEqual([]);
    expect(await f.call("backup.preview", context, inputs["backup.preview"], "key-1")).toMatchObject(refusal("invalid_request", "idempotency_not_supported", null));
  });

  it("is bounded by its own hour, not by the runtime's deadline of an ordinary query", async () => {
    const f = fixture({ queryDeadlineMs: 10 }), { context } = f.admin();
    f.hooks.verifying = () => new Promise(resolve => setTimeout(resolve, 60));
    expect(f.definitions["backup.preview"].timeoutMs).toBe(BACKUP_PREVIEW_MS); expect(BACKUP_PREVIEW_MS).toBe(BACKUP_VERIFICATION_EXTENSION_MS);
    expect(await f.call("backup.preview", context, inputs["backup.preview"])).toMatchObject({ ok: true });
    // Its own limit still ends it, and any other query keeps the runtime's.
    const preview = f.definitions["backup.preview"] as unknown as QueryOperation<unknown, unknown, object, unknown>;
    for (const operation of [{ ...preview, timeoutMs: 10 }, { ...preview, id: "fixture.query" }]) {
      expect(await f.runner.run(operation, context, inputs["backup.preview"]), operation.id).toMatchObject({ ok: false, error: { category: "unavailable", reason: "query_timed_out" } });
    }
  });
});

describe("input", () => {
  it("is refused with one reason and never repeated: no principal, credential or key is an input", async () => {
    const f = fixture(), context = f.world.operator();
    for (const id of served) {
      for (const extra of [{ owner: { kind: "operator" } }, { actorId: "FAKE" }, { directory: "/FAKE" }, { local: true }, ...(id === "backup.status" ? [] : [{ idempotencyKey: "FAKE" }])]) {
        const result = await f.call(id, context, { ...inputs[id], ...extra });
        expect(result, id).toMatchObject(refusal("invalid_request", "invalid_backup_input", refusedEffect(id)));
        expect(JSON.stringify(result), id).not.toContain("FAKE");
      }
    }
    const restore = inputs["backup.restore"];
    const invalid: [BackupOperationId, object][] = [
      ["backup.restore", { backupId: COPY }], ["backup.restore", { ...restore, confirmation: "yes" }], ["backup.restore", { ...restore, path: HOST_PATH }], ["backup.restore", { confirmation: RESTORE_CONFIRMATION }],
      ["backup.create", { path: "relative" }], ["backup.create", { path: HOST_PATH, destinationId: "default" }], ["backup.create", { destinationId: "other" }], ["backup.preview", { backupId: "../FAKE" }],
      ["backup.status", {}], ["backup.status", { idempotencyKey: "key-1" }], ["backup.status", { operationId: MISSING, idempotencyKey: "key-1", request: "create" }], ["backup.remote_retry", { backupId: COPY, generation: 0 }],
    ];
    for (const [id, input] of invalid) expect(await f.call(id, context, input), JSON.stringify(input)).toMatchObject(refusal("invalid_request", "invalid_backup_input", refusedEffect(id)));
    expect(f.calls).toEqual([]);
  });
});

describe("answers the backups must not give", () => {
  const change = (fields: object) => (raw: unknown) => ({ ...raw as object, ...fields });
  const wrong: { [N in BackupOperationId]: [string, (raw: unknown) => unknown][] } = {
    "backup.overview": [["a path", change({ directory: HOST_PATH })], ["a copy with a path", raw => ({ ...raw as object, copies: (raw as { copies: object[] }).copies.map(copy => ({ ...copy, path: HOST_PATH })) })]],
    "backup.create": [["an unknown state", change({ state: "made" })], ["an ID that is none", change({ backupId: HOST_PATH })], ["a path", change({ destination: HOST_PATH })], ["its key", change({ key: "FAKE" })]],
    "backup.preview": [["another copy", raw => ({ ...raw as object, backup: { ...(raw as { backup: object }).backup, id: OTHER } })], ["a path", change({ source: HOST_PATH })]],
    "backup.restore": [["another copy", change({ backupId: OTHER })], ["no copy", change({ backupId: null })], ["an unknown state", change({ state: "queued" })], ["its principal", change({ actorId: "FAKE" })]],
    "backup.status": [["another request", change({ operationId: MISSING })], ["an unknown state", change({ state: "made" })], ["a path", change({ destination: HOST_PATH })]],
    "backup.monitor": [["a path", change({ directory: HOST_PATH })]],
    "backup.remote_status": [["the repository's address", change({ repository: "s3:FAKE" })]],
    "backup.remote_reupload": [["another copy", change({ backupId: OTHER })], ["a snapshot", change({ snapshotId: DIGEST })]],
    "backup.remote_retry": [["another copy", change({ backupId: OTHER })], ["an unknown state", change({ state: "queued" })]],
    "backup.remote_rebind": [["another generation", change({ generation: 2 })], ["the repository's address", change({ repository: "s3:FAKE" })]],
  };

  it.each(ids)("%s refuses every one of them as an internal failure and releases nothing of it", async id => {
    for (const [name, answer] of [...wrong[id], ["a promise", (raw: unknown) => Promise.resolve(raw)] as const]) {
      // The ports outside admission answer with a promise by contract.
      if (name === "a promise" && ["backup.preview", "backup.restore", REBIND].includes(id)) continue;
      const f = fixture(), context = id === REBIND ? f.offline() : f.world.installation().context;
      const input = id === "backup.status" ? { operationId: (await f.ok("backup.create", context, {})).operationId } : inputs[id];
      f.hooks.answer = answer;
      // Offline retains nothing, so a key is refused there.
      const result = await f.call(id, context, input, isMutation(id) ? "key-1" : undefined);
      expect(result, name).toMatchObject({ ok: false, error: isMutation(id) ? { category: "outcome_unknown", effect: "unknown" } : { category: "internal", effect: null } });
      if (name !== "a promise") expect(result, name).toMatchObject({ error: { reason: "invalid_backup_result" } });
      expect(JSON.stringify([result, ...f.idempotency.entries.values()]), name).not.toMatch(/FAKE|secret/);
    }
  });

  it("backup.status refuses a request of the other kind than the key was asked for", async () => {
    const f = fixture(), { context } = f.admin();
    await f.ok("backup.create", context, {}, "key-1");
    f.hooks.answer = () => ({ kind: "restore", operationId: uuid(3, 1), backupId: COPY, state: "requested", createdAt: AT });
    expect(await f.call("backup.status", context, { idempotencyKey: "key-1", request: "create" })).toMatchObject(refusal("internal", "invalid_backup_result", null));
  });
});

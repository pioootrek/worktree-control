import { describe, expect, it } from "vitest";
import { DEFAULT_GODOT_WEB_CONFIG } from "@/shared/contracts/godot-web";
import type { AccountId, ProjectId, ProjectPermission, PublicOperationError, Role } from "@/shared/contracts/operations";
import { systemMutationIds, type SystemOperationId } from "@/shared/contracts/system-operations";
import type { SystemResult } from "@/shared/contracts/system-results";
import type { AcceptedPath } from "./acceptance";
import { SqliteResourceResolver, type ClaimSlotReader, type ProjectDirectoryReader } from "./adapters/sqlite-resolver";
import type { AuthenticationContext, CoordinationSessionRef } from "./authentication-context";
import { OperationError } from "./errors";
import type { MutationOperation, Operation } from "./operation";
import { createWorld, MemoryIdempotency, P } from "./operations-fixture";
import type { ReleaseContext } from "./release";
import type { StoredPrincipal } from "./requirements";
import { OperationRunner, type RunResult } from "./runner";
import { recordingDelivery } from "./runner-fixture";
import { createSystemOperations } from "./system";
import type { SystemOperationPorts, SystemReadRequest, WorkRequester } from "./system-ports";

/**
 * D3-8a: the twelve system definitions through the real runner, decision and
 * SQLite resolver, over an in-memory directory, claim slots and ports. The
 * ports keep an ordered trace of what they did, and the dispatch recheck of
 * the work they accepted. The adapters over the real services are covered by
 * `bootstrap/system.test.ts`.
 */
const PROJECT_A = P("project-a"), PROJECT_B = P("project-b");
const REG = "reg-a1", OTHER = "reg-b1", LOOSE = "reg-loose", GONE = "reg-gone";
const TREE = "/repo/a", TREE_TWO = "/repo/a-two";
const AT = "2026-12-24T10:00:00.000Z";
const RUN = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
const CLAIM = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d", CLAIM_TWO = "0d5e7a7c-5e8b-4b9e-8f3a-2b7c6d5e4f30";
const MINUTE = 60_000;
const FAILURE_TEXT = "export failed: boom";

const inputs = {
  "storage.read": { registrationId: REG },
  "storage.refresh": { registrationId: REG, worktreePath: TREE },
  "storage.cache_delete": { registrationId: REG, worktreePath: TREE, cache: "next" },
  "capacity.read": {},
  "capacity.detail_read": {},
  "capacity.set": { enabled: true, limit: 3 },
  "runtime_logs.read": { registrationId: REG },
  "diagnostics.mcp": {},
  "directory.browse": {},
  "godot_web.configure": { registrationId: REG, config: DEFAULT_GODOT_WEB_CONFIG },
  "godot_web.status": { registrationId: REG },
  "godot_web.rebuild": { registrationId: REG },
} satisfies Record<SystemOperationId, object>;
const ids = Object.keys(inputs) as SystemOperationId[];
const projectIds = ids.filter(id => "registrationId" in inputs[id]);
/** The writes that prepare or declare their commit point; `capacity.set` commits at entry. */
const RETAINED = ["storage.refresh", "storage.cache_delete", "godot_web.configure", "godot_web.rebuild"] as const;
const PREPARED = ["storage.refresh", "storage.cache_delete", "godot_web.configure"] as const;
const isMutation = (id: SystemOperationId) => systemMutationIds.some(mutation => mutation === id);
const refusedEffect = (id: SystemOperationId) => isMutation(id) ? "not_started" : null;

const holder = (registrationId: string) => ({ registrationId, registrationName: `Name of ${registrationId}`, phase: "running" as const });
const HOLDERS = [REG, OTHER, LOOSE, GONE].map(holder);
const capacity = { enabled: true, limit: 8, used: 4, available: 4 };
const snapshot = (worktreePath: string) => ({
  worktreePath, status: "available" as const, measuredAt: AT, totalBytes: 10, nextBytes: 4, nextCacheBytes: 2, nodeModulesBytes: 3, otherBytes: 3, scanFailed: false,
});
/** Every gated field, whatever the caller was granted: the operation itself must drop what the caller may not see. */
const webStatus: SystemResult<"godot_web.status"> = {
  registrationId: REG, configured: true, config: DEFAULT_GODOT_WEB_CONFIG,
  export: {
    state: "failed", watcher: "watching", worktreePath: TREE, current: null, currentStale: false, activeRunId: null, pendingRebuild: false, lastRunId: RUN,
    lastChangeAt: AT, lastFailure: { code: "export_failed", runId: RUN, at: AT, message: FAILURE_TEXT },
  },
};

function readAnswer(request: SystemReadRequest): unknown {
  switch (request.operation) {
    case "storage.read": {
      const paths = request.input.worktreePaths ?? [TREE];
      const detail = { worktreePath: paths[0], history: [], topDirectories: [] };
      return { registrationId: request.input.registrationId, snapshots: paths.map(snapshot), ...(paths.length === 1 ? { detail } : {}) };
    }
    case "capacity.read": return { ...capacity, holders: HOLDERS };
    case "capacity.detail_read": return { ...capacity, holders: HOLDERS, holdersTruncated: false };
    case "runtime_logs.read": return {
      registrationId: request.input.registrationId, lines: ["one", "two", "three"].slice(-request.input.limit), truncated: request.input.limit < 3,
    };
    case "godot_web.status": return { ...webStatus, registrationId: request.input.registrationId };
  }
}

interface Claim { claimId: string; worktreePath: string; expiresAt: number; holder: CoordinationSessionRef }
interface Caller { id: AccountId; credentialId: string; session: CoordinationSessionRef; context: AuthenticationContext; path: AcceptedPath }

function fixture(options: { configured?: boolean } = {}) {
  const world = createWorld();
  const mapping = new Map<string, { projectId: ProjectId | null; version: number }>([
    [REG, { projectId: PROJECT_A, version: 5 }], [OTHER, { projectId: PROJECT_B, version: 7 }], [LOOSE, { projectId: null, version: 9 }],
  ]);
  const directory: ProjectDirectoryReader = {
    registration: id => {
      const row = mapping.get(id);
      return row ? { id, projectId: row.projectId, incarnation: 1, mappingVersion: row.version } : null;
    },
    project: id => id === PROJECT_A || id === PROJECT_B ? { id, status: "active" } : null,
    projects: () => [PROJECT_A, PROJECT_B].map(id => ({ id, status: "active" })),
  };
  const slots = new Map<string, { version: number; claim: Claim | null }>();
  const readSlot: ClaimSlotReader["readSlot"] = (registrationId, now) => {
    const row = slots.get(registrationId);
    if (!row) return null;
    if (!row.claim) return { registrationId, version: row.version, claim: null };
    if (now >= row.claim.expiresAt) return { registrationId, version: row.version + 1, claim: null };
    return { registrationId, version: row.version, claim: { ...row.claim, registrationId, version: row.version } };
  };
  /** The slot rules of the claim store: an acquisition and a release each move the version, a renewal does not. */
  const claims = {
    acquire(session: CoordinationSessionRef, claimId = CLAIM) {
      slots.set(REG, { version: (slots.get(REG)?.version ?? 0) + 1, claim: { claimId, worktreePath: TREE, holder: session, expiresAt: world.clock.now + 30 * MINUTE } });
    },
    renew() { slots.get(REG)!.claim!.expiresAt = world.clock.now + 30 * MINUTE; },
    release() { const row = slots.get(REG)!; row.version++; row.claim = null; },
  };

  /** What the ports did, in order. */
  const calls: string[] = [];
  const by: StoredPrincipal[] = [];
  const work: WorkRequester[] = [];
  const hooks: {
    prepared?: () => void; beforeCommit?: () => void; committed?: () => void; waiting?: () => void;
    granted?: (grants: Parameters<SystemOperationPorts["read"]>[1]) => void; answer?: (raw: unknown) => unknown;
  } = {};
  const answered = <T>(raw: T): T => hooks.answer ? hooks.answer(raw) as T : raw;
  const prepare = () => {
    expect(world.admission.admitted).toBe(false);
    calls.push("prepare");
    hooks.prepared?.();
    return { release() { calls.push("release"); } };
  };
  const admittedWrite = <T>(commit: () => void, value: T): T => {
    expect(world.admission.admitted).toBe(true);
    hooks.beforeCommit?.();
    commit();
    calls.push("effect");
    hooks.committed?.();
    return answered(value);
  };
  const query = (raw: unknown) => {
    expect(world.admission.admitted).toBe(false);
    calls.push("query");
    hooks.waiting?.();
    return answered(raw);
  };
  const ports: SystemOperationPorts = {
    read(request, grants) {
      expect(world.admission.admitted).toBe(true);
      calls.push("read");
      hooks.granted?.(grants);
      return answered(readAnswer(request));
    },
    setCapacity(input, principal) {
      by.push(principal);
      return admittedWrite(() => undefined, { ...capacity, enabled: input.enabled, limit: input.limit });
    },
    async prepareStorageRefresh(input) {
      return { ...prepare(), queue(requester: WorkRequester, commit: () => void) {
        return admittedWrite(() => { commit(); work.push(requester); }, { registrationId: input.registrationId, worktreePath: input.worktreePath, outcome: "queued" as const });
      } };
    },
    async prepareCacheDeletion(input) {
      return { ...prepare(), async remove(principal: StoredPrincipal, commit: () => Promise<void>) {
        expect(world.admission.admitted).toBe(false);
        hooks.beforeCommit?.();
        await commit();
        by.push(principal);
        calls.push("effect");
        hooks.committed?.();
        return answered({ registrationId: input.registrationId, worktreePath: input.worktreePath, cache: "next" as const, removed: true });
      } };
    },
    async prepareGodotWeb(input) {
      return { ...prepare(), write(principal: StoredPrincipal, _release: ReleaseContext, commit: () => void) {
        return admittedWrite(() => { commit(); by.push(principal); }, { registrationId: input.registrationId, configured: input.config !== null });
      } };
    },
    rebuildGodotWeb(input, requester, _release, commit) {
      return admittedWrite(() => { commit(); work.push(requester); }, { registrationId: input.registrationId, outcome: "requested" as const });
    },
    async diagnostics() {
      return query({
        server: { phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 },
        listen: "127.0.0.1:4569", status: "disabled", mcp: null, statusWaits: { waiters: 0, waiterTimers: 0 },
      });
    },
    async browse(input) {
      const files = input.files ? [{ name: "ca.pem", path: "/repo/ca.pem" }] : [];
      return query({ root: "/repo", current: input.path ?? "/repo", parent: null, directories: [{ name: "a", path: TREE }], files, truncated: false });
    },
  };

  const resolver = new SqliteResourceResolver(directory, { reader: { readSlot, readClaim: () => null }, now: () => world.clock.now }, null);
  const definitions = createSystemOperations(options.configured === false ? undefined : ports);
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner({ ...world.runtime({ idempotency }), resolver });

  const grant = (accountId: AccountId, role: Role, projectId = PROJECT_A) => {
    world.grants.grant({ accountId, role, scope: role === "admin" ? { kind: "installation" } : { kind: "project", projectId } });
  };
  /** Maintainers and administrators are human by contract; every other caller here is an agent. */
  const caller = (name: string, role: Role | null): Caller => {
    const human = role === "maintainer" || role === "admin";
    const created: Caller = human ? { ...world.human(name), path: "provider_session" } : { ...world.agent(name), path: "agent_token" };
    if (role) grant(created.id, role);
    return created;
  };
  const demote = ({ id }: Caller) => { world.grants.revokeAll(id); grant(id, "reader"); };
  const closeSession = ({ path, credentialId }: Caller) => world.verifier.update(path, credentialId, current => ({ ...current, coordinationSession: null }));
  const call = <N extends SystemOperationId>(id: N, context: AuthenticationContext, input: object = inputs[id], key?: string) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input, { idempotencyKey: key }) as unknown as Promise<RunResult<SystemResult<N>>>;
  /** Accepts one piece of deferred work and returns its recheck as the owner calls it: synchronous, inside an admission of its own. */
  const accept = async (id: "storage.refresh" | "godot_web.rebuild", from: Caller) => {
    expect(await call(id, from.context)).toMatchObject({ ok: true });
    const requester = work.at(-1)!;
    return () => world.admission.run(() => {
      try { return requester.recheck(); } catch (error) {
        return error instanceof OperationError ? { category: error.category, reason: error.reason } : { error };
      }
    });
  };
  return { world, mapping, slots, claims, calls, by, work, hooks, definitions, idempotency, runner, grant, caller, demote, closeSession, call, accept };
}
type Fixture = ReturnType<typeof fixture>;

const refusal = (category: string, reason: string, effect: PublicOperationError["effect"] = "not_started") =>
  ({ ok: false, error: { category, reason, effect } });
type Reason = readonly [category: string, reason: string];
const HELD: Reason = ["claim_held", "claim_held_by_another_session"];
const DENIED: Reason = ["forbidden", "permission_denied"];
const MASKED: Reason = ["not_found", "resource_not_found"];

describe("permissions", () => {
  const READERS: Role[] = ["reader", "operator", "maintainer", "admin"];
  const allowed: Record<SystemOperationId, Role[]> = {
    "storage.read": READERS,
    "storage.refresh": ["maintainer", "admin"],
    "storage.cache_delete": ["maintainer", "admin"],
    "capacity.read": READERS,
    "capacity.detail_read": ["admin"],
    "capacity.set": ["admin"],
    "runtime_logs.read": READERS,
    "diagnostics.mcp": ["admin"],
    "directory.browse": ["admin"],
    "godot_web.configure": ["maintainer", "admin"],
    "godot_web.status": READERS,
    "godot_web.rebuild": ["operator", "maintainer", "admin"],
  };

  it.each(ids)("%s answers exactly the roles that hold its permission, before any port is asked", async id => {
    for (const role of ["reader", "operator", "maintainer", "admin", "secrets", "executor"] as const) {
      const f = fixture();
      const result = await f.call(id, f.caller(role, role).context);
      if (allowed[id].includes(role)) expect(result, role).toMatchObject({ ok: true, replayed: false });
      else {
        expect(result, role).toMatchObject(refusal(...DENIED, refusedEffect(id)));
        expect(f.calls, role).toEqual([]);
      }
    }
    // Full authority holds every permission and needs no session on an unclaimed registration.
    const full = fixture();
    expect(await full.call(id, full.world.installation().context)).toMatchObject({ ok: true });
    expect(await full.call(id, full.world.operator())).toMatchObject({ ok: true });
  });

  it("denies an account without any grant: masked on a project, forbidden elsewhere", async () => {
    const f = fixture(), stranger = f.caller("stranger", null);
    for (const id of ids) {
      expect(await f.call(id, stranger.context), id).toMatchObject(refusal(...(projectIds.includes(id) ? MASKED : DENIED), refusedEffect(id)));
    }
    expect(f.calls).toEqual([]);
  });

  it("masks an unknown registration, one of another project and one without a project alike", async () => {
    const f = fixture(), maintainer = f.caller("maintainer", "maintainer"), admin = f.caller("admin", "admin");
    for (const id of projectIds) {
      const masked = await f.call(id, maintainer.context, { ...inputs[id], registrationId: "reg-none" });
      expect(masked, id).toMatchObject(refusal(...MASKED, refusedEffect(id)));
      expect(await f.call(id, maintainer.context, { ...inputs[id], registrationId: OTHER }), id).toEqual(masked);
      expect(await f.call(id, admin.context, { ...inputs[id], registrationId: LOOSE }), id).toEqual(masked);
      expect(await f.call(id, f.world.installation().context, { ...inputs[id], registrationId: "reg-none" }), id).toEqual(masked);
    }
    expect(f.calls).toEqual([]);
    for (const id of projectIds) {
      expect(await f.call(id, f.world.installation().context, { ...inputs[id], registrationId: LOOSE }), id).toMatchObject({ ok: true, value: { registrationId: LOOSE } });
    }
  });

  it("refuses a malformed input with one reason and without echoing it", async () => {
    const f = fixture(), admin = f.caller("admin", "admin");
    for (const id of ids) {
      const result = await f.call(id, admin.context, { ...inputs[id], owner: "agent:mcp:secret" });
      expect(result, id).toMatchObject(refusal("invalid_request", "invalid_system_input", refusedEffect(id)));
      expect(JSON.stringify(result), id).not.toContain("secret");
    }
    expect(f.calls).toEqual([]);
  });

  it("answers every operation as unavailable without ports, before any effect", async () => {
    const f = fixture({ configured: false }), admin = f.caller("admin", "admin");
    for (const id of ids) {
      expect(await f.call(id, admin.context), id).toMatchObject(refusal("unavailable", "system_operations_unavailable", refusedEffect(id)));
    }
  });
});

describe("claims", () => {
  it.each(["godot_web.configure", "godot_web.rebuild"] as const)("%s is for the claim holder, or for anyone permitted when nobody holds one", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer"), bob = f.caller("bob", "maintainer");
    f.claims.acquire(bob.session);
    expect(await f.call(id, alice.context)).toMatchObject(refusal(...HELD));
    // Full authority is not exempt.
    expect(await f.call(id, f.world.installation().context)).toMatchObject(refusal(...HELD));
    expect(f.calls).toEqual([]);
    expect(await f.call(id, bob.context)).toMatchObject({ ok: true });
    f.claims.release();
    expect(await f.call(id, alice.context)).toMatchObject({ ok: true });
  });

  it("storage operations do not require the claim: the scan ignores it, and the deletion leaves pinned worktrees to its port", async () => {
    const f = fixture(), alice = f.caller("alice", "maintainer"), bob = f.caller("bob", "maintainer");
    f.claims.acquire(bob.session);
    expect(await f.call("storage.refresh", alice.context)).toMatchObject({ ok: true });
    expect(await f.call("storage.cache_delete", alice.context)).toMatchObject({ ok: true });
  });

  it("refuses a deletion or a configuration when the slot changed after the decision, but not after a renewal", async () => {
    for (const id of ["storage.cache_delete", "godot_web.configure"] as const) {
      const f = fixture(), alice = f.caller("alice", "maintainer"), bob = f.caller("bob", "maintainer");
      f.hooks.beforeCommit = () => { f.claims.acquire(bob.session); f.claims.release(); };
      expect(await f.call(id, alice.context), id).toMatchObject(refusal("conflict", "resource_changed"));
      expect(f.calls, id).toEqual(["prepare", "release"]);
      f.claims.acquire(alice.session);
      f.hooks.beforeCommit = () => { f.world.clock.now += MINUTE; f.claims.renew(); };
      expect(await f.call(id, alice.context), id).toMatchObject({ ok: true });
    }
  });

  it("refuses a rebuild and a configuration when another session claims before the commit", async () => {
    for (const id of ["godot_web.rebuild", "godot_web.configure"] as const) {
      const f = fixture(), alice = f.caller("alice", "maintainer"), bob = f.caller("bob", "maintainer");
      f.hooks.beforeCommit = () => f.claims.acquire(bob.session);
      expect(await f.call(id, alice.context, inputs[id], "key-1"), id).toMatchObject(refusal(...HELD));
      expect(f.calls, id).not.toContain("effect");
      expect(f.idempotency.entries.size, id).toBe(0);
    }
  });
});

describe("retained writes", () => {
  it.each(RETAINED)("%s prepares, commits and then acts, once per key", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    const atCommit: string[][] = [];
    f.hooks.beforeCommit = () => { atCommit.push(f.idempotency.states()); };
    f.hooks.committed = () => { atCommit.push(f.idempotency.states()); };
    const first = await f.call(id, alice.context, inputs[id], "key-1");
    expect(first).toMatchObject({ ok: true, replayed: false, value: { registrationId: REG } });
    expect(atCommit).toEqual([["reserved"], ["started"]]);
    expect(f.calls).toEqual(PREPARED.some(prepared => prepared === id) ? ["prepare", "effect", "release"] : ["effect"]);
    // The audit and the later work name the account, never a session or a credential.
    expect([...f.by, ...f.work.map(requester => requester.by)]).toEqual([{ kind: "account", accountId: alice.id }]);
    const calls = [...f.calls];
    expect(await f.call(id, alice.context, inputs[id], "key-1")).toEqual({ ...first, replayed: true });
    expect(f.calls).toEqual(calls);
  });

  it.each(RETAINED)("%s decides again at its commit and leaves nothing behind when refused", async id => {
    const changes: [Reason, (f: Fixture, alice: Caller) => void][] = [
      [DENIED, (f, alice) => f.demote(alice)],
      [MASKED, (f, alice) => { f.world.grants.revokeAll(alice.id); }],
      [["unauthenticated", "credential_no_longer_valid"], (f, alice) => { f.world.verifier.revoke(alice.path, alice.credentialId); }],
      [["conflict", "resource_changed"], f => { f.mapping.set(REG, { projectId: PROJECT_A, version: 6 }); }],
    ];
    for (const [expected, change] of changes) {
      const f = fixture(), alice = f.caller("alice", "maintainer");
      f.hooks.beforeCommit = () => change(f, alice);
      expect(await f.call(id, alice.context, inputs[id], "key-1"), expected[1]).toMatchObject(refusal(...expected));
      expect(f.calls, expected[1]).not.toContain("effect");
      expect(f.calls.filter(entry => entry === "release"), expected[1]).toHaveLength(f.calls.filter(entry => entry === "prepare").length);
      expect(f.work, expected[1]).toEqual([]);
      expect(f.idempotency.entries.size, expected[1]).toBe(0);
    }
  });

  it.each(PREPARED)("%s refuses a permission lost during its preparation and releases the hold", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    f.hooks.prepared = () => f.demote(alice);
    expect(await f.call(id, alice.context)).toMatchObject(refusal(...DENIED));
    expect(f.calls).toEqual(["prepare", "release"]);
  });

  it.each(RETAINED)("%s reports a port's refusal before the commit as not started and a failure after it as unknown", async id => {
    const before = fixture(), alice = before.caller("alice", "maintainer");
    before.hooks.beforeCommit = () => { throw new OperationError("conflict", "server_running"); };
    expect(await before.call(id, alice.context, inputs[id], "key-1")).toMatchObject(refusal("conflict", "server_running"));
    expect(before.idempotency.entries.size).toBe(0);

    const after = fixture(), bob = after.caller("bob", "maintainer");
    after.hooks.committed = () => { throw new Error("EACCES /secret/path"); };
    const failed = await after.call(id, bob.context, inputs[id], "key-1");
    expect(failed).toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    expect(JSON.stringify(failed)).not.toContain("secret");
    expect(await after.call(id, bob.context, inputs[id], "key-1")).toMatchObject(refusal("outcome_unknown", "previous_attempt_outcome_unknown", "unknown"));
    expect(after.calls.filter(entry => entry === "effect")).toHaveLength(1);
  });

  it.each(RETAINED)("%s never reports a port's own refusal after the commit as one before it", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    f.hooks.committed = () => { throw new OperationError("conflict", "cache_directory_changed"); };
    expect(await f.call(id, alice.context, inputs[id], "key-1")).toMatchObject(refusal("outcome_unknown", "cache_directory_changed", "unknown"));
  });

  it.each(RETAINED)("%s refuses a stale expectedMappingVersion before its commit", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    expect(await f.call(id, alice.context, { ...inputs[id], expectedMappingVersion: 4 })).toMatchObject(refusal("conflict", "mapping_version_conflict"));
    expect(f.calls).not.toContain("effect");
    expect(await f.call(id, alice.context, { ...inputs[id], expectedMappingVersion: 5 })).toMatchObject({ ok: true });
  });

  it.each(RETAINED)("%s decides a replay on the grants of now", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    const again = () => f.call(id, alice.context, inputs[id], "key-1");
    expect(await again()).toMatchObject({ ok: true, replayed: false });
    f.demote(alice);
    expect(await again()).toMatchObject(refusal(...DENIED));
    f.world.grants.revokeAll(alice.id);
    expect(await again()).toMatchObject(refusal(...MASKED));
    f.grant(alice.id, "maintainer");
    expect(await again()).toMatchObject({ ok: true, replayed: true });
    expect(f.calls.filter(entry => entry === "effect")).toHaveLength(1);
  });

  it.each(RETAINED)("%s never releases an answer for another target", async id => {
    const changes = id.startsWith("storage.") ? [{ registrationId: OTHER }, { worktreePath: TREE_TWO }] : [{ registrationId: OTHER }];
    for (const change of changes) {
      const f = fixture(), alice = f.caller("alice", "maintainer");
      f.hooks.answer = raw => ({ ...raw as object, ...change });
      const result = await f.call(id, alice.context);
      expect(result).toMatchObject({ ok: false, error: { effect: "unknown", retry: "inspect_first" } });
      expect(JSON.stringify(result)).not.toContain(Object.values(change)[0]);
    }
  });

  it.each(RETAINED)("%s is delivered through mutationRelease, first and as a replay", async id => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    const operation = f.definitions[id] as unknown as MutationOperation<unknown, unknown, object>;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { options, writes } = recordingDelivery<object>(f.world, { idempotencyKey: "key-1" });
      expect(await f.runner.mutationRelease(operation, alice.context, inputs[id], options)).toEqual({ status: "committed" });
      expect(writes).toMatchObject([{ kind: "commit", value: { registrationId: REG }, admitted: true }]);
    }
    expect(f.calls.filter(entry => entry === "effect")).toHaveLength(1);
  });

  it("receipts of a configuration carry neither the configuration nor an answer that contradicts the request", async () => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    expect(await f.call("godot_web.configure", alice.context)).toEqual({ ok: true, replayed: false, value: { registrationId: REG, configured: true } });
    expect(await f.call("godot_web.configure", alice.context, { registrationId: REG, config: null })).toMatchObject({ ok: true, value: { configured: false } });
    f.hooks.answer = () => ({ registrationId: REG, configured: true });
    expect(await f.call("godot_web.configure", alice.context, { registrationId: REG, config: null })).toMatchObject({ ok: false, error: { effect: "unknown" } });
  });
});

describe("dispatch of accepted work", () => {
  const passes = (f: Fixture) => ({ now: f.world.clock.now });
  const refused = ([category, reason]: Reason) => ({ category, reason });
  const changed = { category: "conflict", reason: "resource_changed" };

  async function accepted(id: "storage.refresh" | "godot_web.rebuild", claimed = false) {
    const f = fixture(), alice = f.caller("alice", "maintainer"), bob = f.caller("bob", "maintainer");
    if (claimed) f.claims.acquire(alice.session);
    const dispatch = await f.accept(id, alice);
    expect(await dispatch()).toEqual(passes(f));
    return { f, alice, bob, dispatch };
  }

  it.each(["storage.refresh", "godot_web.rebuild"] as const)("%s refuses a lost grant, a revoked credential, a remapped registration and a closed listener", async id => {
    const lost = await accepted(id);
    lost.f.demote(lost.alice);
    expect(await lost.dispatch()).toEqual(refused(DENIED));
    lost.f.world.grants.revokeAll(lost.alice.id);
    expect(await lost.dispatch()).toEqual(refused(MASKED));

    const revoked = await accepted(id);
    revoked.f.world.verifier.revoke(revoked.alice.path, revoked.alice.credentialId);
    expect(await revoked.dispatch()).toEqual({ category: "unauthenticated", reason: "credential_no_longer_valid" });

    // Within the same project too, and in another one the caller may use.
    const moved = await accepted(id);
    moved.f.mapping.set(REG, { projectId: PROJECT_A, version: 6 });
    expect(await moved.dispatch()).toEqual(changed);
    moved.f.grant(moved.alice.id, "maintainer", PROJECT_B);
    moved.f.mapping.set(REG, { projectId: PROJECT_B, version: 8 });
    expect(await moved.dispatch()).toEqual(changed);
    moved.f.mapping.delete(REG);
    expect(await moved.dispatch()).toEqual(refused(MASKED));

    const closed = await accepted(id);
    closed.f.world.listenerOpen.value = false;
    expect(await closed.dispatch()).toMatchObject({ reason: "listener_closed" });
  });

  it.each(["storage.refresh", "godot_web.rebuild"] as const)("%s accepted without a claim survives its closed session", async id => {
    const { f, alice, dispatch } = await accepted(id);
    f.closeSession(alice);
    // The closed session itself no longer authorizes a request.
    expect(await f.call(id, alice.context)).toMatchObject({ ok: false, error: { category: "unauthenticated" } });
    f.world.clock.now += 5 * MINUTE;
    expect(await dispatch()).toEqual(passes(f));
  });

  it("starts a scan whoever claims the registration later", async () => {
    const { f, bob, dispatch } = await accepted("storage.refresh");
    f.claims.acquire(bob.session);
    expect(await dispatch()).toEqual(passes(f));
  });

  it("holds an unclaimed rebuild back while anyone holds a later claim, its requester included", async () => {
    const { f, alice, bob, dispatch } = await accepted("godot_web.rebuild");
    for (const session of [bob.session, alice.session]) {
      f.claims.acquire(session);
      expect(await dispatch()).toEqual(refused(HELD));
      f.claims.release();
      expect(await dispatch()).toEqual(passes(f));
    }
  });

  it("binds a rebuild accepted under a claim to that claim and its session", async () => {
    const renewed = await accepted("godot_web.rebuild", true);
    renewed.f.world.clock.now += 20 * MINUTE;
    renewed.f.claims.renew();
    renewed.f.world.clock.now += 20 * MINUTE;
    expect(await renewed.dispatch()).toEqual(passes(renewed.f));

    const released = await accepted("godot_web.rebuild", true);
    released.f.claims.release();
    expect(await released.dispatch()).toEqual(changed);
    released.f.claims.acquire(released.alice.session, CLAIM_TWO);
    expect(await released.dispatch()).toEqual(changed);
    released.f.claims.release();
    released.f.claims.acquire(released.bob.session, CLAIM_TWO);
    expect(await released.dispatch()).toEqual(refused(HELD));

    const closed = await accepted("godot_web.rebuild", true);
    closed.f.closeSession(closed.alice);
    expect(await closed.dispatch()).toEqual({ category: "unauthenticated", reason: "coordination_session_changed" });
  });

  it("gives the recheck to no other declared write", async () => {
    const f = fixture(), alice = f.caller("alice", "maintainer");
    for (const id of RETAINED) {
      const definition = f.definitions[id] as unknown as MutationOperation<unknown, unknown, object>;
      const effect = definition.effect as { run(input: unknown, scope: object): unknown };
      let scoped = false;
      const observed = { ...definition, effect: { ...effect, run: (input: unknown, scope: object) => { scoped = "workDispatch" in scope; return effect.run(input, scope); } } };
      expect(await f.runner.run(observed as unknown as Operation<unknown, unknown, object>, alice.context, inputs[id]), id).toMatchObject({ ok: true });
      expect(scoped, id).toBe(id === "storage.refresh" || id === "godot_web.rebuild");
    }
  });
});

describe("capacity", () => {
  it("shows a slot holder only with claims:manage in its project, and always counts every slot", async () => {
    const f = fixture();
    const shown = async (context: AuthenticationContext) => {
      const result = await f.call("capacity.read", context);
      expect(result).toMatchObject({ ok: true, value: capacity });
      if (!result.ok) throw new Error("expected capacity");
      // Nothing says that a holder was left out.
      expect(Object.keys(result.value).sort()).toEqual(["available", "enabled", "holders", "limit", "used"]);
      return result.value.holders.map(({ registrationId }) => registrationId);
    };
    expect(await shown(f.caller("reader", "reader").context)).toEqual([]);
    const operator = f.caller("operator", "operator");
    expect(await shown(operator.context)).toEqual([REG]);
    f.grant(operator.id, "reader", PROJECT_B);
    expect(await shown(operator.context)).toEqual([REG]);
    f.grant(operator.id, "operator", PROJECT_B);
    expect(await shown(operator.context)).toEqual([REG, OTHER]);
    expect(await shown(f.caller("admin", "admin").context)).toEqual([REG, OTHER]);
    // A registration without a project is shown to full authority only; one that no longer exists to nobody.
    expect(await shown(f.world.installation().context)).toEqual([REG, OTHER, LOOSE]);
  });

  it("lists every holder in the installation detail", async () => {
    const f = fixture();
    expect(await f.call("capacity.detail_read", f.caller("admin", "admin").context)).toMatchObject({ ok: true, value: { ...capacity, holders: HOLDERS, holdersTruncated: false } });
  });

  it("sets an absolute value, retains nothing and refuses an answer that did not take it", async () => {
    const f = fixture(), admin = f.caller("admin", "admin");
    expect(await f.call("capacity.set", admin.context, { enabled: false, limit: 5 })).toMatchObject({ ok: true, value: { enabled: false, limit: 5 } });
    expect(f.by).toEqual([{ kind: "account", accountId: admin.id }]);
    expect(await f.call("capacity.set", admin.context, inputs["capacity.set"], "key-1")).toMatchObject(refusal("invalid_request", "idempotency_not_supported"));
    expect(f.by).toHaveLength(1);
    f.hooks.answer = () => capacity;
    expect(await f.call("capacity.set", admin.context)).toMatchObject({ ok: false, error: { effect: "unknown", retry: "inspect_first" } });
  });
});

describe("reads", () => {
  const invalid = refusal("internal", "invalid_system_result", null);

  it("covers the selected worktree with detail, or exactly the requested paths", async () => {
    const f = fixture(), reader = f.caller("reader", "reader");
    expect(await f.call("storage.read", reader.context)).toMatchObject({ ok: true, value: { snapshots: [{ worktreePath: TREE }], detail: { worktreePath: TREE } } });
    const both = { registrationId: REG, worktreePaths: [TREE, TREE_TWO] };
    expect(await f.call("storage.read", reader.context, both)).toEqual({ ok: true, replayed: false, value: { registrationId: REG, snapshots: [snapshot(TREE), snapshot(TREE_TWO)] } });
    const one = { registrationId: REG, worktreePaths: [TREE_TWO] };
    f.hooks.answer = () => readAnswer({ operation: "storage.read", input: { registrationId: REG, worktreePaths: [TREE] } } as SystemReadRequest);
    expect(await f.call("storage.read", reader.context, one)).toMatchObject(invalid);
    f.hooks.answer = () => readAnswer({ operation: "storage.read", input: both } as SystemReadRequest);
    expect(await f.call("storage.read", reader.context)).toMatchObject(invalid);
  });

  it("bounds log lines by the request and refuses answers for another registration or with unknown fields", async () => {
    const f = fixture(), reader = f.caller("reader", "reader");
    expect(await f.call("runtime_logs.read", reader.context, { registrationId: REG, limit: 2 })).toMatchObject({ ok: true, value: { lines: ["two", "three"], truncated: true } });
    f.hooks.answer = raw => ({ ...raw as object, lines: ["one", "two", "three"] });
    expect(await f.call("runtime_logs.read", reader.context, { registrationId: REG, limit: 2 })).toMatchObject(invalid);
    for (const id of ["storage.read", "runtime_logs.read", "godot_web.status"] as const) {
      for (const change of [{ registrationId: OTHER }, { token: "wsi-secret" }]) {
        f.hooks.answer = raw => ({ ...raw as object, ...change });
        const result = await f.call(id, reader.context);
        expect(result, id).toMatchObject(invalid);
        expect(JSON.stringify(result), id).not.toContain(Object.values(change)[0]);
      }
    }
  });

  it("tells a port what the caller may see", async () => {
    const f = fixture(), operator = f.caller("operator", "operator");
    const seen: object[] = [];
    f.hooks.granted = grants => { seen.push({ logs: grants.logs, config: grants.config, holders: [PROJECT_A, PROJECT_B, null].map(grants.holder) }); };
    await f.call("godot_web.status", operator.context);
    await f.call("capacity.read", operator.context);
    expect(seen).toEqual([{ logs: true, config: true, holders: [false, false, false] }, { logs: false, config: false, holders: [true, false, false] }]);
  });

  it("drops the failure text without logs:read and the configuration without config:read, whatever the port returned", () => {
    const { definitions } = fixture();
    const status = (granted: ProjectPermission[]) => {
      // No role holds project:read without the other two, so the gate is exercised on the projection itself.
      const release = {
        can: (permission: ProjectPermission, projectId: ProjectId | null) => projectId === PROJECT_A && granted.includes(permission),
        resources: { registration: { ref: { kind: "registration", id: REG }, projectId: PROJECT_A, version: 5, relation: null } },
      } as unknown as ReleaseContext;
      return definitions["godot_web.status"].project({ input: { registrationId: REG }, raw: structuredClone(webStatus) }, release);
    };
    expect(status(["logs:read", "config:read"])).toEqual(webStatus);
    const plain = status([]);
    expect(plain).not.toHaveProperty("config");
    expect(plain.export!.lastFailure).toEqual({ code: "export_failed", runId: RUN, at: AT });
    expect(status(["logs:read"])).not.toHaveProperty("config");
    expect(status(["logs:read"]).export!.lastFailure).toHaveProperty("message", FAILURE_TEXT);
    expect(status(["config:read"])).toHaveProperty("config", DEFAULT_GODOT_WEB_CONFIG);
    expect(status(["config:read"]).export!.lastFailure).not.toHaveProperty("message");
  });

  it("waits for diagnostics and directories outside admission and decides again before the answer", async () => {
    for (const id of ["diagnostics.mcp", "directory.browse"] as const) {
      const f = fixture(), admin = f.caller("admin", "admin");
      expect(await f.call(id, admin.context), id).toMatchObject({ ok: true });
      f.hooks.waiting = () => { f.world.grants.revokeAll(admin.id); };
      expect(await f.call(id, admin.context), id).toMatchObject(refusal(...DENIED, null));
      expect(f.calls, id).toEqual(["query", "query"]);
    }
  });

  it("lists certificate files only when they were asked for", async () => {
    const f = fixture(), admin = f.caller("admin", "admin");
    expect(await f.call("directory.browse", admin.context, { files: "certificates" })).toMatchObject({ ok: true, value: { files: [{ name: "ca.pem" }] } });
    f.hooks.answer = raw => ({ ...raw as object, files: [{ name: "ca.pem", path: "/repo/ca.pem" }] });
    expect(await f.call("directory.browse", admin.context)).toMatchObject(invalid);
  });
});

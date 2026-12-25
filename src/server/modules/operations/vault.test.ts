import { describe, expect, it } from "vitest";
import { FRESH_LOGIN_WINDOW_MS, type AccountId, type ProjectId, type PublicOperationError, type Role } from "@/shared/contracts/operations";
import { vaultMutationIds, vaultOperationIds, type VaultMutationId, type VaultOperationId } from "@/shared/contracts/vault-operations";
import type { VaultResult } from "@/shared/contracts/vault-results";
import { SqliteResourceResolver, type ProjectDirectoryReader } from "./adapters/sqlite-resolver";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import type { MutationOperation, Operation } from "./operation";
import { createWorld, MemoryIdempotency, P, presented } from "./operations-fixture";
import type { StoredPrincipal } from "./requirements";
import { OperationRunner, type RunResult } from "./runner";
import { recordingDelivery } from "./runner-fixture";
import { createVaultOperations } from "./vault";
import type { VaultOperationPorts, VaultReadRequest, VaultWriteRequest } from "./vault-ports";

/**
 * D3-9: the six Vault definitions through the real runner, decision and SQLite
 * resolver, over an in-memory directory and ports that record what they were
 * asked. The real Vault, store and transports are covered by
 * `vault-transports.test.ts`.
 */
const PROJECT_A = P("project-a"), PROJECT_B = P("project-b");
const REG = "reg-a1", OTHER = "reg-b1", LOOSE = "reg-loose";
const ENTRY = "entry-1", AT = "2026-12-24T10:00:00.000Z";
const NAME = "FAKE_VARIABLE", VALUE = "FAKE_DEV_ONLY_VALUE_987654321";

const inputs = {
  "vault.import": { registrationId: REG, name: "app", dotenv: `${NAME}=${VALUE}` },
  "vault.update": { registrationId: REG, entryId: ENTRY, expectedRevision: 4, values: { [NAME]: VALUE, FAKE_OLD: null } },
  "vault.list": { registrationId: REG },
  "vault.read": { registrationId: REG, entryId: ENTRY },
  "vault.audit": { registrationId: REG },
  "vault.recover_key": {},
} satisfies Record<VaultOperationId, object>;
const ids = vaultOperationIds;
const projectIds = ids.filter(id => id !== "vault.recover_key");
const WRITES = ["vault.import", "vault.update"] as const;
const refusedEffect = (id: VaultOperationId) => vaultMutationIds.some(mutation => mutation === id) ? "not_started" : null;
const COUNTS = { recovered: 2, current: 1, unreadable: 0 };

function readAnswer({ operation, input: { registrationId } }: VaultReadRequest): unknown {
  const metadata = { entryId: ENTRY, name: "app", revision: 4, createdAt: AT, updatedAt: AT };
  switch (operation) {
    case "vault.list": return { registrationId, entries: [{ ...metadata, variableNames: [NAME] }] };
    case "vault.read": return { registrationId, ...metadata, values: { [NAME]: VALUE } };
    case "vault.audit": return { registrationId, events: [{ at: AT, operation: "vault.import", actor: { kind: "installation" }, entryId: ENTRY }] };
  }
}
function writeAnswer({ operation, input }: VaultWriteRequest): object {
  return operation === "vault.import" ? { registrationId: input.registrationId, entryId: ENTRY, name: input.name, revision: 1 }
    : { registrationId: input.registrationId, entryId: input.entryId, name: input.name ?? "app", revision: input.expectedRevision + 1 };
}

interface Caller { id: AccountId; context: AuthenticationContext }
type Kind = "human" | "agent";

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
  /** What the ports did, in order, and for whom. */
  const calls: string[] = [], by: StoredPrincipal[] = [];
  const hooks: { beforeCommit?: () => void; committed?: () => void; answer?: (raw: unknown) => unknown } = {};
  const answered = (raw: unknown) => hooks.answer ? hooks.answer(raw) : raw;
  const committed = (principal: StoredPrincipal, commit: () => void, raw: unknown) => {
    expect(world.admission.admitted).toBe(true);
    hooks.beforeCommit?.();
    commit();
    calls.push("effect"); by.push(principal);
    hooks.committed?.();
    return answered(raw);
  };
  const ports: VaultOperationPorts = {
    read(request) {
      expect(world.admission.admitted).toBe(true);
      calls.push("read");
      return answered(readAnswer(request));
    },
    write: (request, principal, _release, commit) => committed(principal, commit, writeAnswer(request)),
    recoverKey: (_input, principal, commit) => committed(principal, commit, COUNTS),
  };
  const slots = { reader: { readSlot: () => null, readClaim: () => null }, now: () => world.clock.now };
  const definitions = createVaultOperations(options.configured === false ? undefined : ports);
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner({ ...world.runtime({ idempotency }), resolver: new SqliteResourceResolver(directory, slots, null) });

  const grant = (accountId: AccountId, role: Role, projectId = PROJECT_A) => {
    world.grants.grant({ accountId, role, scope: role === "admin" ? { kind: "installation" } : { kind: "project", projectId } });
  };
  const caller = (name: string, kind: Kind, role: Role | null, projectId = PROJECT_A): Caller => {
    const created = kind === "human" ? world.human(name) : world.agent(name);
    if (role) grant(created.id, role, projectId);
    return created;
  };
  const secrets = () => caller("vera", "agent", "secrets");
  const demote = ({ id }: Caller) => { world.grants.revokeAll(id); grant(id, "reader"); };
  const call = <N extends VaultOperationId>(id: N, context: AuthenticationContext, input: object = inputs[id], key?: string) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input, { idempotencyKey: key }) as unknown as Promise<RunResult<VaultResult<N>>>;
  /** The three listeners' own full authority: a token, the unix socket and an open installation. */
  const full = () => {
    world.verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
    return {
      token: world.installation().context, operator: world.operator(), "token operator": world.boundary("token", "unix").mint(presented()),
      open: world.boundary("open", "mcp").mint(presented()), "open dashboard": world.boundary("open", "api").mint(presented()),
    };
  };
  return { world, mapping, calls, by, hooks, definitions, idempotency, runner, grant, caller, secrets, demote, call, full };
}

const refusal = (category: string, reason: string, effect: PublicOperationError["effect"] = "not_started") =>
  ({ ok: false, error: { category, reason, effect } });
const DENIED = ["forbidden", "permission_denied"] as const, MASKED = ["not_found", "resource_not_found"] as const;

describe("who may use the Vault", () => {
  const SECRETS = ["secrets agent", "secrets human"], MANAGERS = ["maintainer human", "admin human"];
  const allowed: Record<VaultOperationId, string[]> = {
    "vault.import": SECRETS, "vault.update": SECRETS, "vault.list": SECRETS, "vault.read": SECRETS,
    "vault.audit": MANAGERS, "vault.recover_key": ["admin human"],
  };
  const callers: [Role, Kind][] = [
    ["reader", "agent"], ["reader", "human"], ["operator", "agent"], ["operator", "human"], ["maintainer", "human"],
    ["secrets", "agent"], ["secrets", "human"], ["executor", "agent"], ["admin", "human"],
  ];

  it.each(ids)("%s answers exactly the roles that hold its permission, before the Vault is asked", async id => {
    for (const [role, kind] of callers) {
      const f = fixture(), name = `${role} ${kind}`, result = await f.call(id, f.caller(role, kind, role).context);
      if (allowed[id].includes(name)) expect(result, name).toMatchObject({ ok: true, replayed: false });
      else {
        const [category, reason] = id === "vault.recover_key" && kind === "agent" ? ["forbidden", "human_only"] : DENIED;
        expect(result, name).toMatchObject(refusal(category, reason, refusedEffect(id)));
        expect(f.calls, name).toEqual([]);
      }
    }
  });

  it("gives full authority every operation in token, open and better-auth mode, a registration without a project included", async () => {
    const f = fixture();
    for (const [name, context] of Object.entries(f.full())) {
      for (const id of ids) {
        expect(await f.call(id, context), `${name} ${id}`).toMatchObject({ ok: true });
        if (id !== "vault.recover_key") expect(await f.call(id, context, { ...inputs[id], registrationId: LOOSE }), `${name} ${id}`).toMatchObject({ ok: true, value: { registrationId: LOOSE } });
      }
    }
  });

  it("an administrator needs a secrets role of their own for the values", async () => {
    const f = fixture(), admin = f.caller("ada", "human", "admin");
    expect(await f.call("vault.read", admin.context)).toMatchObject(refusal(...DENIED, null));
    f.grant(admin.id, "secrets");
    expect(await f.call("vault.read", admin.context)).toMatchObject({ ok: true, value: { values: { [NAME]: VALUE } } });
  });

  it("masks an unknown registration, one of another project and one without a project alike, whatever entry was named", async () => {
    const f = fixture(), admin = f.caller("ada", "human", "admin"), agent = f.secrets(), stranger = f.caller("sam", "agent", null);
    f.grant(admin.id, "secrets");
    for (const id of projectIds) {
      const caller = id === "vault.audit" ? f.caller("mia", "human", "maintainer") : agent;
      const masked = await f.call(id, caller.context, { ...inputs[id], registrationId: "reg-none" });
      expect(masked, id).toMatchObject(refusal(...MASKED, refusedEffect(id)));
      expect(await f.call(id, caller.context, { ...inputs[id], registrationId: OTHER }), id).toEqual(masked);
      expect(await f.call(id, admin.context, { ...inputs[id], registrationId: LOOSE }), id).toEqual(masked);
      expect(await f.call(id, stranger.context), id).toEqual(masked);
    }
    // The unknown entry is the Vault's own answer, so only a caller who may read the registration gets it.
    f.hooks.answer = () => { throw new OperationError("not_found", "vault_entry_not_found"); };
    expect(await f.call("vault.read", stranger.context, { registrationId: REG, entryId: "entry-none" })).toMatchObject(refusal(...MASKED, null));
    expect(f.calls).toEqual([]);
    expect(await f.call("vault.read", agent.context, { registrationId: REG, entryId: "entry-none" })).toMatchObject(refusal("not_found", "vault_entry_not_found", null));
  });

  it("follows the registration to its new project at once", async () => {
    const f = fixture(), before = f.secrets(), after = f.caller("wim", "agent", "secrets", PROJECT_B);
    for (const id of ["vault.import", "vault.update", "vault.list", "vault.read"] as const) {
      f.mapping.set(REG, { projectId: PROJECT_A, version: 5 });
      expect(await f.call(id, before.context), id).toMatchObject({ ok: true });
      expect(await f.call(id, after.context), id).toMatchObject(refusal(...MASKED, refusedEffect(id)));
      f.mapping.set(REG, { projectId: PROJECT_B, version: 8 });
      expect(await f.call(id, before.context), id).toMatchObject(refusal(...MASKED, refusedEffect(id)));
      expect(await f.call(id, after.context), id).toMatchObject({ ok: true });
    }
  });

  it("recovers a key for a human administrator with a fresh login, and never for an agent", async () => {
    const f = fixture();
    const login = (name: string, authenticatedAt: number | null) => {
      const human = f.world.human(name, { authenticatedAt });
      f.grant(human.id, "admin");
      return human.context;
    };
    const now = f.world.clock.now;
    for (const [name, at] of [["old", now - FRESH_LOGIN_WINDOW_MS], ["unknown", null]] as const) {
      expect(await f.call("vault.recover_key", login(name, at)), name).toMatchObject(refusal("login_stale", "fresh_login_required"));
    }
    expect(f.calls).toEqual([]);
    expect(await f.call("vault.recover_key", login("fresh", now - FRESH_LOGIN_WINDOW_MS + 1))).toEqual({ ok: true, replayed: false, value: COUNTS });
    // The other five need no fresh login.
    const stale = f.world.human("stale", { authenticatedAt: now - FRESH_LOGIN_WINDOW_MS });
    f.grant(stale.id, "secrets"); f.grant(stale.id, "maintainer");
    for (const id of projectIds) expect(await f.call(id, stale.context), id).toMatchObject({ ok: true });
  });

  it("is not registered on the worker and offline listeners, for full authority and before the input is parsed", async () => {
    const f = fixture(), worker = f.world.agent("worker", "worker");
    f.grant(worker.id, "secrets");
    const contexts = [f.world.installation("worker").context, worker.context, ...(["token", "open", "better-auth"] as const).map(mode => mintOfflineContext({ mode, lockHeld: () => true }))];
    for (const id of ids) {
      expect(f.definitions[id].excludedListeners, id).toEqual(["worker", "offline"]);
      for (const context of contexts) {
        for (const input of [inputs[id], { invalid: true }]) {
          expect(await f.call(id, context, input), `${id} ${context.listener}`).toMatchObject(refusal("not_found", "operation_not_registered", refusedEffect(id)));
        }
      }
    }
    expect(f.calls).toEqual([]);
  });
});

describe("input", () => {
  it("is refused with one of two reasons and never repeated", async () => {
    const f = fixture(), context = f.world.installation().context;
    for (const id of ids) {
      for (const extra of [{ [NAME]: VALUE }, { grantId: ENTRY }, { proof: { signature: VALUE } }]) {
        const result = await f.call(id, context, { ...inputs[id], ...extra });
        expect(result, id).toMatchObject(refusal("invalid_request", "invalid_vault_input", refusedEffect(id)));
        expect(JSON.stringify(result), id).not.toContain("FAKE");
      }
    }
    const dotenv = await f.call("vault.import", context, { registrationId: REG, name: "app", dotenv: `${NAME}=$${VALUE}` });
    expect(dotenv).toMatchObject(refusal("invalid_request", "invalid_vault_dotenv"));
    expect(JSON.stringify(dotenv)).not.toContain("FAKE");
    expect(f.calls).toEqual([]);
  });

  it("is answered as unavailable without a Vault, before any effect", async () => {
    const f = fixture({ configured: false }), { token } = f.full();
    for (const id of ids) expect(await f.call(id, token), id).toMatchObject(refusal("unavailable", "vault_operations_unavailable", refusedEffect(id)));
  });

  it.each(WRITES)("%s refuses a stale expectedMappingVersion before its commit", async id => {
    const f = fixture(), agent = f.secrets();
    expect(await f.call(id, agent.context, { ...inputs[id], expectedMappingVersion: 4 }, "key-1")).toMatchObject(refusal("conflict", "mapping_version_conflict"));
    expect(f.calls).toEqual([]);
    expect(f.idempotency.entries.size).toBe(0);
    expect(await f.call(id, agent.context, { ...inputs[id], expectedMappingVersion: 5 }, "key-1")).toMatchObject({ ok: true, replayed: false });
  });
});

describe("writes", () => {
  /** A caller who may make each write, and the grant it rests on. */
  const writer = (f: ReturnType<typeof fixture>, id: VaultMutationId) => id === "vault.recover_key" ? f.caller("ada", "human", "admin") : f.secrets();

  it.each(vaultMutationIds)("%s commits before it writes, once per key, in the name of the account", async id => {
    const f = fixture(), caller = writer(f, id), states: string[][] = [];
    f.hooks.beforeCommit = () => { states.push(f.idempotency.states()); };
    f.hooks.committed = () => { states.push(f.idempotency.states()); };
    const first = await f.call(id, caller.context, inputs[id], "key-1");
    expect(first).toMatchObject({ ok: true, replayed: false });
    expect(states).toEqual([["reserved"], ["started"]]);
    expect(await f.call(id, caller.context, inputs[id], "key-1")).toEqual({ ...first, replayed: true });
    expect(f.calls).toEqual(["effect"]);
    expect(f.by).toEqual([{ kind: "account", accountId: caller.id }]);
  });

  it.each(WRITES)("%s answers, retains and replays an ID, a name and a revision, and nothing the entry holds", async id => {
    const f = fixture(), { context } = f.secrets();
    const value = { registrationId: REG, entryId: ENTRY, name: "app", revision: id === "vault.import" ? 1 : 5 };
    expect(await f.call(id, context, inputs[id], "key-1")).toEqual({ ok: true, replayed: false, value });
    expect(await f.call(id, context, inputs[id], "key-1")).toEqual({ ok: true, replayed: true, value });
    const [record] = [...f.idempotency.entries.values()];
    expect(record).toMatchObject({ state: "completed", result: value });
    expect(record.fingerprint).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
    expect(JSON.stringify([...f.idempotency.entries])).not.toContain("FAKE");
    // The same key with other values is another request, and says no more than that.
    const values = { [NAME]: `${VALUE}_2` };
    const conflict = await f.call(id, context, id === "vault.import" ? { registrationId: REG, name: "app", values } : { ...inputs[id], values }, "key-1");
    expect(conflict).toMatchObject(refusal("conflict", "idempotency_conflict"));
    expect(JSON.stringify(conflict)).not.toContain("FAKE");
    expect(f.calls).toEqual(["effect"]);
  });

  it.each(vaultMutationIds)("%s decides a replay on the grants of now", async id => {
    const f = fixture(), caller = writer(f, id), again = () => f.call(id, caller.context, inputs[id], "key-1");
    expect(await again()).toMatchObject({ ok: true, replayed: false });
    f.demote(caller);
    expect(await again()).toMatchObject(refusal(...DENIED));
    f.world.grants.revokeAll(caller.id);
    expect(await again()).toMatchObject(id === "vault.recover_key" ? refusal(...DENIED) : refusal(...MASKED));
    f.grant(caller.id, id === "vault.recover_key" ? "admin" : "secrets");
    expect(await again()).toMatchObject({ ok: true, replayed: true });
    expect(f.calls).toEqual(["effect"]);
  });

  it.each(vaultMutationIds)("%s does not start when the grant or the credential is lost before the effect", async id => {
    for (const change of ["grant", "credential"] as const) {
      const f = fixture(), caller = f.world.human("ada");
      f.grant(caller.id, id === "vault.recover_key" ? "admin" : "secrets");
      // The second admission is the one the effect would run in.
      f.world.admission.onAdmit = event => {
        if (event.n !== 2) return;
        if (change === "grant") f.demote(caller); else f.world.verifier.revoke("provider_session", caller.credentialId);
      };
      expect(await f.call(id, caller.context, inputs[id], "key-1"), change)
        .toMatchObject(change === "grant" ? refusal(...DENIED) : refusal("unauthenticated", "credential_no_longer_valid"));
      expect(f.calls, change).toEqual([]);
      expect(f.idempotency.entries.size, change).toBe(0);
    }
  });

  it.each(WRITES)("%s does not start when the registration moves before the effect", async id => {
    const f = fixture(), agent = f.secrets();
    f.grant(agent.id, "secrets", PROJECT_B);
    f.world.admission.onAdmit = event => { if (event.n === 2) f.mapping.set(REG, { projectId: PROJECT_B, version: 8 }); };
    expect(await f.call(id, agent.context, inputs[id], "key-1")).toMatchObject(refusal("conflict", "resource_changed"));
    expect(f.calls).toEqual([]);
  });

  it.each(vaultMutationIds)("%s reports the Vault's refusal before the commit as not started and a failure after it as unknown", async id => {
    const before = fixture();
    before.hooks.beforeCommit = () => { throw new OperationError("conflict", "vault_conflict"); };
    expect(await before.call(id, writer(before, id).context, inputs[id], "key-1")).toMatchObject(refusal("conflict", "vault_conflict"));
    expect(before.idempotency.entries.size).toBe(0);

    const after = fixture(), caller = writer(after, id);
    after.hooks.committed = () => { throw new Error(`EACCES /secret/key ${VALUE}`); };
    const failed = await after.call(id, caller.context, inputs[id], "key-1");
    expect(failed).toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    expect(JSON.stringify(failed)).not.toMatch(/secret|FAKE/);
    expect(await after.call(id, caller.context, inputs[id], "key-1")).toMatchObject(refusal("outcome_unknown", "previous_attempt_outcome_unknown", "unknown"));
    expect(after.calls).toEqual(["effect"]);
  });

  it.each(vaultMutationIds)("%s is delivered through mutationRelease, first and as a replay", async id => {
    const f = fixture(), caller = writer(f, id), operation = f.definitions[id] as unknown as MutationOperation<unknown, unknown, object>;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { options, writes } = recordingDelivery<object>(f.world, { idempotencyKey: "key-1" });
      expect(await f.runner.mutationRelease(operation, caller.context, inputs[id], options)).toEqual({ status: "committed" });
      expect(writes).toMatchObject([{ kind: "commit", admitted: true }]);
      expect(JSON.stringify(writes)).not.toContain("FAKE");
    }
    expect(f.calls).toEqual(["effect"]);
  });
});

describe("answers the Vault must not give", () => {
  const change = (fields: object) => (raw: unknown) => ({ ...raw as object, ...fields });
  const promised = (raw: unknown) => Promise.resolve(raw);
  const wrong: { [N in VaultOperationId]: [string, (raw: unknown) => unknown][] } = {
    "vault.import": [["another registration", change({ registrationId: OTHER })], ["another name", change({ name: "other" })], ["another revision", change({ revision: 2 })], ["a value", change({ values: { [NAME]: VALUE } })]],
    "vault.update": [["another registration", change({ registrationId: OTHER })], ["another entry", change({ entryId: "entry-2" })], ["another revision", change({ revision: 4 })], ["a value", change({ values: { [NAME]: VALUE } })]],
    "vault.list": [["another registration", change({ registrationId: OTHER })], ["a value", change({ entries: [{ entryId: ENTRY, name: "app", revision: 1, createdAt: AT, updatedAt: AT, variableNames: [NAME], values: { [NAME]: VALUE } }] })]],
    "vault.read": [["another registration", change({ registrationId: OTHER })], ["another entry", change({ entryId: "entry-2" })], ["the ciphertext", change({ ciphertext: VALUE })]],
    "vault.audit": [["another registration", change({ registrationId: OTHER })], ["a value", change({ events: [{ at: AT, operation: "vault.import", actor: { kind: "installation" }, entryId: ENTRY, value: VALUE }] })]],
    "vault.recover_key": [["a registration", change({ registrationId: REG })], ["a negative count", change({ recovered: -1 })]],
  };

  it.each(ids)("%s refuses every one of them as an internal failure and releases nothing of it", async id => {
    for (const [name, answer] of [...wrong[id], ["a promise", promised] as const]) {
      const f = fixture();
      f.hooks.answer = answer;
      const result = await f.call(id, f.world.installation().context, inputs[id], refusedEffect(id) ? "key-1" : undefined);
      const reason = name === "a promise" ? "vault_not_synchronous" : "invalid_vault_result";
      // A write had passed its commit point, so its internal failure is an unknown outcome.
      expect(result, name).toMatchObject(refusedEffect(id) ? refusal("outcome_unknown", reason, "unknown") : refusal("internal", reason, null));
      expect(JSON.stringify([result, ...f.idempotency.entries]), name).not.toContain("FAKE");
    }
  });
});

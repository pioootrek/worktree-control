import { describe, expect, it, vi } from "vitest";
import { configurationMutationIds, configurationOperationIds, type ConfigurationMutationId, type ConfigurationOperationId } from "@/shared/contracts/configuration-operations";
import { claimSlotRef } from "./claim-address";
import { createConfigurationOperations, type ConfigurationOperationPorts } from "./configuration";
import { OperationError } from "./errors";
import { OperationRegistry } from "./operation";
import { createWorld, MemoryIdempotency, P } from "./operations-fixture";
import { OperationRunner } from "./runner";
import { deferred, tick } from "./runner-fixture";

const registrationId = "reg-1";
const input = { registrationId };
const projectId = P("project-a");
const slot = claimSlotRef(registrationId);
const admin = { kind: "installation" as const };
const scope = { kind: "project" as const, projectId };
const secret = "sensitive_value_123";
const values = { _KEY: secret, NEW: null };
const sample = { id: "node:test", name: "test", adapter: "node" as const, timeoutMs: 2000 };
const refused = (category: string, reason: string, effect: string | null = "not_started") => ({ ok: false, error: { category, reason, effect } });

function fixture() {
  const world = createWorld();
  world.resolver.addProject(projectId).put({ kind: "registration", id: registrationId }, projectId)
    .put(slot, projectId, { kind: "claim", holder: null });
  const reader = world.agent("reader"), owner = world.human("admin"), writer = world.agent("secret");
  world.grants.grant({ accountId: reader.id, role: "reader", scope })
    .grant({ accountId: owner.id, role: "admin", scope: admin })
    .grant({ accountId: writer.id, role: "secrets", scope });
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner(world.runtime({ idempotency }));
  const release = vi.fn(), effect = vi.fn();
  const precommit = vi.fn();
  const repositoryPath = "/repo";
  const discover = vi.fn<ConfigurationOperationPorts["discover"]>(async () => [{ worktreePath: repositoryPath, presets: [sample] }]);
  const ports: ConfigurationOperationPorts = {
    read: request => ({ ...input, revision: 1, ...("name" in request.input ? { name: request.input.name } : {}), values: { _KEY: secret } }),
    prepare: async () => ({
      release,
      write(_by, _release, commit) {
        precommit();
        commit();
        effect();
        return { ...input, revision: 2, name: "default", variableNames: Object.keys(values) };
      },
    }),
    repositoryPath: () => repositoryPath,
    discover,
    presets: (plan, _release, canRun) => ({ registrationId, worktrees: plan.worktrees.map(tree => ({
      worktreePath: tree.worktreePath, presets: tree.presets.map(({ id, timeoutMs }) => ({ id, timeoutMs, enqueueable: canRun })),
    })) }),
  };
  const ops = createConfigurationOperations(ports);
  const registry = new OperationRegistry();
  for (const operation of Object.values(ops)) registry.register(operation);
  const registered = (id: ConfigurationOperationId) => {
    const operation = registry.get(id);
    if (!operation || operation.kind === "stream") throw new Error(`Missing operation ${id}`);
    return operation;
  };
  return { world, ops, registry, registered, idempotency, runner, reader, writer, owner, effect, release, precommit, discover };
}

describe("configuration decisions", () => {
  it("binds each write to the registration and its own claim, including for full authority", async () => {
    const f = fixture();
    expect(f.registry.ids()).toEqual([...configurationOperationIds].sort());
    expect(f.registry.ids()).toHaveLength(19);
    const fields: Record<ConfigurationMutationId, object> = {
      "config.tls_set": { mode: "off" }, "config.environment_structure_set": { variableNames: [] },
      "config.environment_values_set": { values }, "profile.structure_save": { name: "dev", variableNames: [] },
      "profile.values_set": { name: "dev", values }, "profile.delete": { name: "dev" },
      "profile.select": { name: "dev", expectedRevision: 0 },
      "preset.timeout_set": { worktreePath: "/repo", presetId: "node:test", timeoutMs: null, expectedRevision: 1 },
      "test_profile.structure_save": { name: "test", variableNames: [] }, "test_profile.values_set": { name: "test", values },
      "test_profile.delete": { name: "test" }, "test_preset.assign_profile": { presetId: "node:test", name: null },
    };
    f.world.resolver.setRelation(slot, { kind: "claim", holder: f.owner.session });
    for (const id of configurationMutationIds) {
      expect(f.ops[id].secret !== undefined, id).toBe(id.endsWith("values_set"));
      const answer = await f.runner.run(f.registered(id), f.world.operator(), { ...input, ...fields[id] });
      expect(answer, id).toMatchObject(refused("claim_held", "claim_held_by_another_session"));
    }
    expect(f.effect).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
  });

  it("keeps literal reads independent of configuration and administration", async () => {
    const f = fixture();
    for (const id of ["config.environment_values_read", "profile.values_read", "test_profile.values_read"] as const) {
      const raw = id === "config.environment_values_read" ? input : { ...input, name: "dev" };
      for (const { context } of [f.reader, f.owner]) {
        expect(await f.runner.run(f.registered(id), context, raw)).toMatchObject(refused("forbidden", "permission_denied", null));
      }
      expect(await f.runner.run(f.registered(id), f.writer.context, raw)).toMatchObject({ ok: true, value: { values: { _KEY: secret } } });
    }
    for (const id of ["profile.list", "test_profile.list", "config.read"] as const) {
      expect(await f.runner.run(f.registered(id), f.writer.context, input)).toMatchObject(refused("forbidden", "permission_denied", null));
      // The fixture sends literals to every read. A structure read must reject that projection.
      expect(await f.runner.run(f.registered(id), f.reader.context, input)).toMatchObject(refused("internal", "invalid_configuration_result", null));
    }
  });

  it.each(["config.environment_values_set", "profile.values_set", "test_profile.values_set"] as const)(
    "%s retains a keyed digest and a flat receipt and reauthorizes replay", async id => {
      const f = fixture();
      const raw = { ...input, values, ...(id === "config.environment_values_set" ? {} : { name: "default" }) };
      const run = () => f.runner.run(f.registered(id), f.writer.context, raw, { idempotencyKey: "write" });
      expect(await f.runner.run(f.registered(id), f.owner.context, raw)).toMatchObject(refused("forbidden", "permission_denied"));
      const value = { ...input, revision: 2, name: "default", variableNames: ["_KEY", "NEW"] };
      expect(await run()).toEqual({ ok: true, value, replayed: false });
      expect(await run()).toEqual({ ok: true, value, replayed: true });
      const records = [...f.idempotency.entries.values()];
      expect(records).toHaveLength(1);
      expect(records[0].fingerprint).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
      expect(JSON.stringify(records)).not.toContain(secret);
      f.world.grants.revokeAll(f.writer.id).grant({ accountId: f.writer.id, role: "reader", scope });
      expect(await run()).toMatchObject(refused("forbidden", "permission_denied"));
      expect(f.effect).toHaveBeenCalledOnce();
      expect(f.release).toHaveBeenCalledOnce();
    });

  it.each(["grant", "claim", "mapping"])("rechecks a changed %s at the store commit callback", async change => {
    const f = fixture();
    f.precommit.mockImplementationOnce(() => {
      if (change === "claim") f.world.resolver.setRelation(slot, { kind: "claim", holder: f.owner.session });
      else if (change === "mapping") f.world.resolver.move({ kind: "registration", id: registrationId }, projectId);
      else f.world.grants.revokeAll(f.writer.id);
    });
    const answer = await f.runner.run(f.ops["config.environment_values_set"], f.writer.context, { ...input, values }, { idempotencyKey: "race" });
    expect(answer).toMatchObject(change === "claim" ? refused("claim_held", "claim_held_by_another_session")
      : change === "mapping" ? refused("conflict", "resource_changed") : refused("not_found", "resource_not_found"));
    expect(f.effect).not.toHaveBeenCalled();
    expect(f.release).toHaveBeenCalledOnce();
    expect(f.idempotency.states()).toEqual([]);
  });

  it("masks a parentless registration from accounts while the operator can still act", async () => {
    const f = fixture();
    f.world.resolver.move({ kind: "registration", id: registrationId }, null).move(slot, null);
    const op = f.ops["config.environment_values_set"];
    expect(await f.runner.run(op, f.writer.context, { ...input, values })).toMatchObject(refused("not_found", "resource_not_found"));
    expect(await f.runner.run(op, f.world.operator(), { ...input, values })).toMatchObject({ ok: true });
    expect(f.effect).toHaveBeenCalledOnce();
  });

  it.each(["session", "token"])("rejects a stale %s immediately before commit", async change => {
    const f = fixture();
    f.precommit.mockImplementationOnce(() => {
      if (change === "token") f.world.verifier.revoke("agent_token", f.writer.credentialId);
      else f.world.verifier.update("agent_token", f.writer.credentialId, current => ({ ...current, coordinationSession: null }));
    });
    const answer = await f.runner.run(f.ops["config.environment_values_set"], f.writer.context, { ...input, values }, { idempotencyKey: "race" });
    expect(answer).toMatchObject(refused("unauthenticated", change === "token" ? "credential_no_longer_valid" : "coordination_session_changed"));
    expect(f.effect).not.toHaveBeenCalled();
    expect(f.idempotency.states()).toEqual([]);
  });

  it("shares discovery and decides tests:run independently for each caller at release", async () => {
    const f = fixture(), gate = deferred(), started = deferred();
    f.discover.mockImplementationOnce(async () => {
      expect(f.world.admission.admitted).toBe(false);
      started.resolve();
      await gate.promise;
      return [{ worktreePath: "/repo", presets: [sample] }];
    });
    const list = f.ops["test_preset.list"];
    const first = f.runner.run(list, f.reader.context, input);
    await started.promise;
    const second = f.runner.run(list, f.owner.context, input);
    await tick();
    f.world.grants.revokeAll(f.owner.id).grant({ accountId: f.owner.id, role: "reader", scope });
    f.world.grants.grant({ accountId: f.reader.id, role: "operator", scope });
    gate.resolve();
    const answer = (enqueueable: boolean) => ({ ok: true, value: { ...input, worktrees: [
      { worktreePath: "/repo", presets: [{ id: sample.id, timeoutMs: sample.timeoutMs, enqueueable }] },
    ] }, replayed: false });
    expect(await first).toEqual(answer(true));
    expect(await second).toEqual(answer(false));
    expect(f.discover).toHaveBeenCalledOnce();
  });

  it("never shares the discovery of one worktree with that of another or of the whole registration", async () => {
    const f = fixture(), gate = deferred();
    f.discover.mockImplementation(async (_repository, _signal, path) => {
      await gate.promise;
      return [{ worktreePath: path ?? "/repo", presets: [sample] }];
    });
    const list = f.ops["test_preset.list"];
    const answers = [undefined, "/repo/a", "/repo/b", "/repo/a"].map(path =>
      f.runner.run(list, f.reader.context, path === undefined ? input : { ...input, worktreePath: path }));
    await tick();
    gate.resolve();
    const paths = (await Promise.all(answers)).map(answer => answer.ok && answer.value.worktrees.map(tree => tree.worktreePath));
    expect(paths).toEqual([["/repo"], ["/repo/a"], ["/repo/b"], ["/repo/a"]]);
    expect(f.discover).toHaveBeenCalledTimes(3);
  });

  it("says nothing about a path to a caller without tests:read, also when access ends during discovery", async () => {
    const f = fixture(), list = f.ops["test_preset.list"], stranger = f.world.agent("stranger");
    const hidden = refused("not_found", "resource_not_found", null);
    expect(await f.runner.run(list, stranger.context, { ...input, worktreePath: "/nowhere" })).toMatchObject(hidden);
    expect(f.discover).not.toHaveBeenCalled();
    f.discover.mockImplementation(async () => { throw new OperationError("conflict", "worktree_unavailable"); });
    expect(await f.runner.run(list, f.reader.context, { ...input, worktreePath: "/nowhere" })).toMatchObject(refused("conflict", "worktree_unavailable", null));
    f.discover.mockImplementation(async () => {
      f.world.grants.revokeAll(f.reader.id);
      throw new OperationError("conflict", "worktree_unavailable");
    });
    expect(await f.runner.run(list, f.reader.context, { ...input, worktreePath: "/nowhere" })).toMatchObject(hidden);
  });
});

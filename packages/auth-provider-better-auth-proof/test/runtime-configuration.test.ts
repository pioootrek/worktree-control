import { describe, expect, it } from "vitest";
import { readCommitted } from "./fixture";
import { REGISTRATION, runtimeFixture, WORKTREE } from "./runtime-operations-fixture";
import { UNKNOWN_API_PATH } from "../../../src/shared/contracts/unknown-api-path";

const target = { registrationId: REGISTRATION };
const staging = { ...target, name: "staging" };
const preset = { ...target, worktreePath: WORKTREE, presetId: "node:test" };
const literal = "provider-configuration-fixture-literal";
const denied = { status: 403, body: { error: { category: "forbidden", reason: "permission_denied" } } };
const held = { status: 409, body: { error: { category: "claim_held", reason: "claim_held_by_another_session", effect: "not_started" } } };
const stale = { status: 409, body: { error: { category: "conflict", reason: "revision_conflict", effect: "not_started" } } };

async function fixture() {
  const f = await runtimeFixture();
  await f.startController();
  const [maintainer] = await f.humans(1);
  await f.grant(maintainer.accountId, "maintainer");
  const secretsOnly = async () => {
    const [secrets] = await f.humans(1);
    await f.grant(secrets.accountId, "secrets");
    return secrets;
  };
  return { ...f, maintainer, secretsOnly };
}

describe("D3-6: provider configuration through /api/operations", () => {
  it("retires the cookie envelope and legacy project routes before any configuration work", async () => {
    const { maintainer, listTrees, changed } = await fixture();
    const legacy = { operation: "select_environment_profile", projectId: REGISTRATION, name: "default", expectedRevision: 0, idempotencyKey: "legacy" };
    const paths = ["tls", "environment", "environment-profiles", "environment-profile-selection",
      "test-environment-profiles", "test-preset-timeouts", "test-preset-profiles"];
    for (const path of ["/api/runtime/configuration", ...paths.map(name => `/api/projects/${REGISTRATION}/${name}`)]) {
      expect(await maintainer.call(path, legacy), path).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      expect(await maintainer.call(path, legacy, {}, false), path).toMatchObject({ status: 404, body: UNKNOWN_API_PATH });
    }
    expect(listTrees).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it("separates structure and secrets for all three environments and retains only safe receipts", async () => {
    const { maintainer, secretsOnly, databasePath, grant, revoke } = await fixture();
    const secrets = await secretsOnly();
    const cases = [
      { structure: "config.environment_structure_set", list: "config.read", read: "config.environment_values_read", write: "config.environment_values_set",
        input: target, name: "default" },
      { structure: "profile.structure_save", list: "profile.list", read: "profile.values_read", write: "profile.values_set",
        input: staging, name: staging.name },
      { structure: "test_profile.structure_save", list: "test_profile.list", read: "test_profile.values_read", write: "test_profile.values_set",
        input: staging, name: staging.name },
    ];
    for (const { structure, list, read, write, input, name } of cases) {
      const declaration = { ...input, variableNames: ["_KEY"] };
      const patch = { ...input, values: { _KEY: literal } };
      expect(await secrets.run(list, target), list).toMatchObject(denied);
      expect(await secrets.run(structure, declaration, "denied"), structure).toMatchObject(denied);
      expect(await maintainer.run(structure, declaration, "declare"), structure).toMatchObject({ status: 200 });
      expect(await maintainer.run(read, input), read).toMatchObject(denied);
      expect(await maintainer.run(write, patch, "denied"), write).toMatchObject(denied);
      expect((await secrets.run(read, input)).body.values).toEqual({});
      expect(await secrets.run(write, { ...input, values: { UNDECLARED: literal } }, "unknown")).toMatchObject({
        status: 400, body: { error: { reason: "unknown_variable", effect: "not_started" } },
      });

      const first = await secrets.run(write, patch, "write");
      expect(first.status, write).toBe(200);
      expect(first.body).toEqual({ ...target, name, revision: expect.any(Number), variableNames: ["_KEY"] });
      const replay = await secrets.run(write, patch, "write");
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);
      expect(await secrets.run(write, { ...input, values: { _KEY: "changed" } }, "write")).toMatchObject({
        status: 409, body: { error: { reason: "idempotency_conflict" } },
      });
      const reshaped = await maintainer.run(structure, { ...input, variableNames: ["_KEY", "ADDED"] }, "reshape");
      expect(reshaped).toMatchObject({ status: 200, body: { revision: first.body.revision + 1 } });
      const view = await maintainer.run(list, target);
      expect(view.status, list).toBe(200);
      expect(JSON.stringify(view.body)).toContain("_KEY");
      expect(JSON.stringify(view.body)).not.toContain(literal);
      expect((await secrets.run(read, input)).body.values).toEqual({ _KEY: literal });
    }
    const author = `account:${secrets.accountId}`;
    const records = readCommitted(databasePath, db => ({
      receipts: db.prepare("SELECT * FROM operation_idempotency WHERE state='completed' AND principal=? AND operation_id GLOB '*values_set'").all(author),
      audits: db.prepare("SELECT * FROM audit_events WHERE actor=? AND event_type GLOB '*values_set'").all(author),
    }));
    expect(records.receipts).toHaveLength(3);
    expect(records.audits).toHaveLength(3);
    expect(JSON.stringify(records)).not.toContain(literal);
    const config = await maintainer.run("config.read", target);
    expect(config.status).toBe(200);
    expect(JSON.stringify(config.body)).not.toContain(literal);

    // Keep the project visible after revocation so replay must fail on the specific permission.
    await grant(secrets.accountId, "reader");
    await revoke(secrets.accountId, "secrets");
    expect(await secrets.run("test_profile.values_set", { ...staging, values: { _KEY: literal } }, "write")).toMatchObject(denied);
  });

  it("requires the exact claiming session and still checks the holder's permission and runtime state", async () => {
    const { maintainer, secretsOnly, start, stop } = await fixture();
    const secrets = await secretsOnly();
    await maintainer.open();
    await secrets.open();
    const tree = { ...target, worktreePath: WORKTREE };
    const claim = await maintainer.run("claim.acquire", { ...tree, reason: "configure" }, "acquire");
    expect(claim).toMatchObject({ status: 200, body: { claimId: expect.any(String) } });
    const structure = { ...target, variableNames: ["KEY"] };
    const patch = { ...target, values: { KEY: literal } };
    expect(await maintainer.run("config.environment_structure_set", structure, "unbound", "")).toMatchObject(held);
    expect(await maintainer.run("config.environment_structure_set", structure, "bound")).toMatchObject({ status: 200 });
    expect(await maintainer.run("config.environment_values_set", patch, "no-permission")).toMatchObject(denied);
    expect(await secrets.run("config.environment_values_set", patch, "not-holder")).toMatchObject(held);
    expect((await secrets.run("config.environment_values_read", target)).body.values).toEqual({});
    expect(await maintainer.run("runtime.start", tree, "start")).toMatchObject({ status: 200, body: { outcome: "completed" } });
    expect(await maintainer.run("config.environment_structure_set", { ...target, variableNames: [] }, "active")).toMatchObject({
      status: 409, body: { error: { reason: "runtime_active", effect: "not_started" } },
    });
    expect(start).toHaveBeenCalledOnce();
    expect(stop).not.toHaveBeenCalled();
    expect(await maintainer.run("runtime.stop", target, "stop")).toMatchObject({ status: 200 });
    expect(await maintainer.run("claim.release", { ...target, claimId: claim.body.claimId }, "release")).toMatchObject({ status: 200 });
    expect(await secrets.run("config.environment_values_set", patch, "unclaimed")).toMatchObject({ status: 200 });
    expect((await secrets.run("config.environment_values_read", target)).body.values).toEqual({ KEY: literal });
    expect(await maintainer.run("claim.acquire", { ...tree, reason: "protect" }, "acquire-again")).toMatchObject({ status: 200 });
    expect(await secrets.run("config.environment_values_set", patch, "unclaimed")).toMatchObject(held);
  });

  it("serializes profile selection and discovered timeout overrides on a shared revision without restarting", async () => {
    const { maintainer, start, stop } = await fixture();
    const saved = await maintainer.run("profile.structure_save", { ...staging, variableNames: [] }, "save");
    expect(saved).toMatchObject({ status: 200, body: { revision: expect.any(Number) } });
    const expectedRevision = saved.body.revision as number;
    const select = { ...staging, expectedRevision };
    const timeout = { ...preset, expectedRevision, timeoutMs: 2345 };
    expect(await maintainer.run("profile.select", select, "select")).toMatchObject({ status: 200, body: { revision: expectedRevision + 1 } });
    expect(await maintainer.run("preset.timeout_set", timeout, "stale-timeout")).toMatchObject(stale);
    expect(await maintainer.run("preset.timeout_set", { ...timeout, expectedRevision: expectedRevision + 1 }, "timeout")).toMatchObject({
      status: 200, body: { revision: expectedRevision + 2 },
    });
    expect(await maintainer.run("profile.select", { ...select, name: "default", expectedRevision: expectedRevision + 1 }, "stale-select")).toMatchObject(stale);
    expect(await maintainer.run("profile.select", select, "select")).toMatchObject({ status: 200, body: { revision: expectedRevision + 1 } });
    expect(await maintainer.run("config.read", target)).toMatchObject({ status: 200, body: {
      selectedEnvironmentProfile: staging.name, testPresetTimeouts: { "node:test": 2345 }, revision: expectedRevision + 2,
    } });
    expect(await maintainer.run("test_preset.list", target)).toMatchObject({ status: 200, body: {
      worktrees: [{ worktreePath: WORKTREE, presets: [{ id: "node:test", timeoutMs: 2345, enqueueable: true }] }],
    } });
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });

  it("applies TLS settings and protects referenced profiles until the assignment is removed", async () => {
    const { maintainer, start } = await fixture();
    const assignment = { ...staging, presetId: "node:test" };
    expect(await maintainer.run("config.tls_set", { ...target, mode: "generated" }, "tls")).toMatchObject({ status: 200 });
    expect(await maintainer.run("profile.structure_save", { ...staging, variableNames: [] }, "dev")).toMatchObject({ status: 200 });
    expect(await maintainer.run("test_profile.structure_save", {
      ...staging, variableNames: [], mode: "inherit-server-profile", serverProfile: staging.name,
    }, "test")).toMatchObject({ status: 200 });
    expect(await maintainer.run("test_preset.assign_profile", assignment, "assign")).toMatchObject({ status: 200 });
    expect(await maintainer.run("config.read", target)).toMatchObject({
      status: 200, body: { tlsMode: "generated", testPresetProfiles: { "node:test": staging.name } },
    });
    expect(await maintainer.run("test_preset.list", target)).toMatchObject({
      status: 200, body: { worktrees: [{ presets: [{ id: "node:test", enqueueable: false }] }] },
    });
    for (const operation of ["test_profile.delete", "profile.delete"]) {
      expect(await maintainer.run(operation, staging, "protected")).toMatchObject({
        status: 409, body: { error: { reason: "profile_in_use", effect: "not_started" } },
      });
    }
    expect(await maintainer.run("test_preset.assign_profile", { ...assignment, name: null }, "unassign")).toMatchObject({ status: 200 });
    expect(await maintainer.run("test_profile.delete", staging, "delete-test")).toMatchObject({ status: 200 });
    expect(await maintainer.run("profile.delete", staging, "delete-dev")).toMatchObject({ status: 200 });
    expect(start).not.toHaveBeenCalled();
  });

  it.each(["role revocation", "sign-out"])("refuses a write after %s during Git discovery", async change => {
    const { maintainer, humans, listTrees, revoke, grant, changed } = await fixture();
    const [reader] = await humans(1);
    await grant(reader.accountId, "reader");
    await grant(maintainer.accountId, "reader");
    const before = await reader.run("profile.list", target);
    expect(before.status).toBe(200);
    listTrees.mockImplementationOnce(async path => {
      if (change === "role revocation") await revoke(maintainer.accountId, "maintainer");
      else expect((await maintainer.call("/api/auth/sign-out")).status).toBe(200);
      return [{ path, head: "c".repeat(40), shortHead: "ccccccc", branch: "main", detached: false, locked: false, prunable: false }];
    });
    const reply = await maintainer.run("profile.structure_save", { ...staging, variableNames: [] }, "lost-authority");
    expect(reply).toMatchObject(change === "role revocation" ? denied : { status: 401, body: { error: { category: "unauthenticated" } } });
    expect(reply.body.error.effect).toBe("not_started");
    expect(listTrees).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    expect((await reader.run("profile.list", target)).body).toEqual(before.body);
  });
});

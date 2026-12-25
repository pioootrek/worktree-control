import { describe, expect, it, vi } from "vitest";
import { seedProjectRole } from "./account-seeds";
import { REGISTRATION, runtimeFixture } from "./runtime-operations-fixture";
import { sleep } from "./strict-fixture";

/**
 * The Vault operations (D3-9) behind real provider sessions on the mounted
 * controller: a signed-in human has the Vault of a project through its secrets
 * role alone, and a call that waited behind a held provider transaction is
 * decided on the authority of its own admission.
 */
const VALUE = "FAKE_DEV_ONLY_VALUE_987654321", VALUES = { FAKE_NAME: VALUE };
const error = (category: string, reason: string) => ({ error: expect.objectContaining({ category, reason }) });
const masked = { status: 404, body: error("not_found", "resource_not_found") }, denied = { status: 403, body: error("forbidden", "permission_denied") };

async function fixture() {
  const f = await runtimeFixture({ vault: true });
  await f.startController();
  const [human] = await f.humans(1);
  const stored = () => f.core(store => store.devVault.load(REGISTRATION));
  /** The entry of a human who holds the secrets role from here on. */
  const entry = async () => {
    await f.grant(human!.accountId, "secrets");
    const imported = await human!.run("vault.import", { registrationId: REGISTRATION, name: "app", values: VALUES });
    expect(imported).toMatchObject({ status: 200, body: { name: "app", revision: 1 } });
    return { registrationId: REGISTRATION, entryId: imported.body.entryId as string };
  };
  return { f, human: human!, stored, entry };
}

describe("the Vault behind a provider session", () => {
  it("opens for the secrets role alone and closes with it, for a session that stays signed in", async () => {
    const { f, human, stored, entry } = await fixture();
    const input = { registrationId: REGISTRATION, name: "app", values: VALUES };
    expect(await human.run("vault.import", input)).toMatchObject(masked);
    // An operator runs the project's server and still cannot name or read a value.
    await f.grant(human.accountId, "operator");
    for (const [operation, body] of [["vault.import", input], ["vault.list", { registrationId: REGISTRATION }], ["vault.audit", { registrationId: REGISTRATION }]] as const) {
      expect(await human.run(operation, body), operation).toMatchObject(denied);
    }
    await f.revoke(human.accountId, "operator");
    expect(await stored()).toBeNull();

    const target = await entry();
    expect(await human.run("vault.read", target)).toMatchObject({ status: 200, body: { values: VALUES } });
    expect(await human.run("vault.audit", { registrationId: REGISTRATION })).toMatchObject(denied);
    expect(await human.run("vault.recover_key", {})).toMatchObject(denied);
    await f.revoke(human.accountId, "secrets");
    expect(await human.run("vault.read", target)).toMatchObject(masked);
  });

  it.each(["vault.read", "vault.update"] as const)("decides a %s that waited behind the provider without the role it lost meanwhile", async operation => {
    const { f, human, stored, entry } = await fixture(), target = await entry(), before = await stored();
    const release = await f.holdProvider();
    let settled = false;
    // Queued first, so it is committed before the call is decided.
    const revoked = f.core(store => { seedProjectRole(store, human.accountId, f.projectId, "secrets", false); });
    const pending = human.run(operation, operation === "vault.read" ? target : { ...target, expectedRevision: 1, values: { FAKE_NAME: "FAKE_OTHER" } }).finally(() => { settled = true; });
    // The revocation and the call behind it.
    await vi.waitFor(() => expect(f.admission().queuedCore).toBeGreaterThanOrEqual(2));
    await sleep(50);
    expect(settled).toBe(false);
    await release(); await revoked;
    const reply = await pending;
    expect(reply).toMatchObject(masked);
    expect(JSON.stringify(reply.body)).not.toContain("FAKE_");
    expect(await stored()).toEqual(before);
  });
});

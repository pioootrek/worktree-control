import { afterEach, describe, expect, it } from "vitest";
import { legacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import { DevVaultOperations } from "@/server/modules/dev-vault";
import { vaultFixture, FAKE_DOTENV } from "@/server/modules/dev-vault/test-fixture";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { ProcessManager } from "@/server/process-manager";
import { loadProof, HUMAN_EMAIL, HUMAN_PASSWORD } from "./fixture";
import { gate } from "./strict-fixture";
import type { ProofFaultInjection } from "../src/index";

const FAKE_VALUE = "FAKE_DEV_ONLY_VALUE_987654321";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
/**
 * The Vault on strict live admission behind a held provider write. The
 * contention is a real local enrollment of the fixture's active human account
 * (D3-1a: no owner exists to enroll), paused after the provider user is
 * provisioned and then rolled back. `operations` serve `f.vault` (the
 * historical owner path through the fixture's isolated stand-in, and current
 * agents); `product` serves the Vault as the controller composes it.
 */
async function fixture() {
  const f = vaultFixture(), faults: ProofFaultInjection = {};
  f.store.requireAdmission();
  const { runtime, evidence } = await loadProof(f.store, faults);
  cleanups.push(() => f.close(), () => f.store.closeAfterDrain(), () => runtime.dispose());
  const lifecycle = new ProjectLifecycle(f.store, new ProcessManager());
  const operations = new DevVaultOperations(f.vault, lifecycle), product = new DevVaultOperations(f.productVault, lifecycle);
  const run = <T>(op: () => T | Promise<T>) => f.store.admission.run(op);
  function hold() {
    const paused = gate(), resume = gate();
    faults.afterProvisionedUser = async () => { paused.open(); await resume.opened; throw new Error("fixture rollback"); };
    const pending = runtime.provisionLocal({ principalId: f.human, email: HUMAN_EMAIL, name: "fixture", password: HUMAN_PASSWORD, actor: "test" }).catch(() => undefined);
    return { paused: paused.opened, resume: resume.open, pending };
  }
  return { f, operations, product, run, hold, evidence };
}
describe("vault freshness at strict live admission", () => {
  it("expires a previously valid historical owner proof while queued behind a human enrollment, without exposing plaintext", async () => {
    const { f, operations, hold, evidence } = await fixture();
    const command = f.command({ operation: "read", ...f.imported }), proof = f.proof(command);
    const pause = hold();
    try {
      await pause.paused;
      const pending = operations.execute({ command, proof }, f.owner);
      const denied = expect(pending).rejects.toMatchObject({ code: "vault_proof_expired" });
      f.advance(60_001); pause.resume(); await pause.pending; await denied;
      expect(JSON.stringify(evidence)).not.toContain(FAKE_DOTENV);
    } finally { pause.resume(); await pause.pending; }
  });

  it("rechecks a revoked read grant before returning retained plaintext replay", async () => {
    const { f, operations, run, hold, evidence } = await fixture();
    const grant = await run(() => f.approve(f.request("read"), "until-revoked"));
    const command = f.command({ operation: "read", ...f.imported, grantId: grant.id });
    const first = await operations.execute({ command }, f.first.actor);
    expect(JSON.stringify(first)).toContain(FAKE_VALUE);
    const pause = hold();
    try {
      await pause.paused;
      const revoke = run(() => f.execute({ operation: "revoke", grantId: grant.id }));
      const pending = operations.execute({ command }, f.first.actor);
      const denied = expect(pending).rejects.toMatchObject({ code: "vault_denied" });
      pause.resume(); await pause.pending; await revoke; await denied;
      expect(JSON.stringify(evidence)).not.toContain(FAKE_VALUE);
    } finally { pause.resume(); await pause.pending; }
  });

  it("denies an agent's retained plaintext after its credential is revoked while queued", async () => {
    const { f, operations, run, hold, evidence } = await fixture();
    const grant = await run(() => f.approve(f.request("read"), "until-revoked"));
    const command = f.command({ operation: "read", ...f.imported, grantId: grant.id });
    expect(JSON.stringify(await operations.execute({ command }, f.first.actor))).toContain(FAKE_VALUE);
    const pause = hold();
    try {
      await pause.paused;
      // The historical agent token ends through the test-only legacy writer (D3-1c removed the identity service's revocation).
      const revoke = run(() => legacyAgentTokens(f.store, f.identity, f.installation).revoke(f.first.actor.credentialId));
      const denied = expect(operations.execute({ command }, f.first.actor)).rejects.toMatchObject({ code: "vault_denied" });
      pause.resume(); await pause.pending; await revoke; await denied;
      expect(JSON.stringify(evidence)).not.toContain(FAKE_VALUE);
    } finally { pause.resume(); await pause.pending; }
  });

  it("denies a disabled agent account's retained plaintext and pending approval while queued", async () => {
    const { f, operations, run, hold, evidence } = await fixture();
    const grant = await run(() => f.approve(f.request("read"), "until-revoked"));
    const pendingRequest = await run(() => f.request("read"));
    const command = f.command({ operation: "read", ...f.imported, grantId: grant.id });
    expect(JSON.stringify(await operations.execute({ command }, f.first.actor))).toContain(FAKE_VALUE);
    const pause = hold();
    try {
      await pause.paused;
      const disable = run(() => f.disableAccount(f.first.principalId));
      const denied = expect(operations.execute({ command }, f.first.actor)).rejects.toMatchObject({ code: "vault_denied" });
      pause.resume(); await pause.pending;
      await expect(disable).resolves.toMatchObject({ kind: "agent", changed: true });
      await denied;
      await expect(Promise.resolve().then(() => run(() => f.approve(pendingRequest)))).rejects.toMatchObject({ code: "vault_denied" });
      expect(JSON.stringify(evidence)).not.toContain(FAKE_VALUE);
    } finally { pause.resume(); await pause.pending; }
  });

  it("refuses the historical owner path in the controller's composition while queued, with a fresh authentic proof", async () => {
    const { f, product, hold, evidence } = await fixture();
    const command = f.command({ operation: "read", ...f.imported });
    const pause = hold();
    try {
      await pause.paused;
      const pending = product.execute({ command, proof: f.proof(command) }, f.owner);
      const denied = expect(pending).rejects.toMatchObject({ code: "vault_denied" });
      pause.resume(); await pause.pending; await denied;
      await pending.catch((error: unknown) => expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(FAKE_VALUE));
      expect(JSON.stringify(evidence)).not.toContain(FAKE_VALUE);
    } finally { pause.resume(); await pause.pending; }
  });
});

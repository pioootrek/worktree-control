import { resumeFixtureSecurity } from "./fixtures/protected-security";
import { controllerRestoreBoundary } from "../../restore-requests";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { DevVaultService } from "@/server/modules/dev-vault";
import { AuthenticationService } from "@/server/modules/authentication";
import { IdentityService } from "@/server/modules/identity";
import { retiredOwnerAuthority, vaultFixture, type VaultIdentity } from "@/server/modules/dev-vault/test-fixture";
import { SqliteStateStore } from "./index";

const fixtures: ReturnType<typeof vaultFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.close(); });
describe("vault SQLite atomicity and backup", () => {
  it("rejects stale state CAS so competing once consumers cannot both commit", () => {
    const f = vaultFixture(); fixtures.push(f);
    const first = f.store.devVault.load(f.project.id)!, second = f.store.devVault.load(f.project.id)!;
    expect(f.store.devVault.commit(f.project.id, first.version, first.ciphertext)).toBe(true);
    expect(f.store.devVault.commit(f.project.id, second.version, second.ciphertext)).toBe(false);
  });
  it("does not consume a once grant when the atomic commit fails", () => {
    const f = vaultFixture(); fixtures.push(f);
    const grant = f.approve(f.request("read"));
    const cmd = f.command({ operation: "read", ...f.imported, grantId: grant.id });
    const store = f.store.devVault;
    const unavailable = new DevVaultService({ load: p => store.load(p), projectExists: p => store.projectExists(p), commit: () => false },
      { key: () => f.key }, f.identity, f.verifier, () => f.now);
    expect(() => unavailable.execute({ command: cmd }, f.first.actor)).toThrow("vault_conflict");
    expect(f.execute(cmd, f.first.actor)).toMatchObject({ environment: { FAKE_DEV_KEY_NAME: "FAKE_DEV_ONLY_VALUE_987654321" } });
  });
  it("roundtrips encrypted state through full backup/restore without bundling a key or exposing metadata", async () => {
    const f = vaultFixture(); fixtures.push(f);
    const backup = join(f.root, "backup"), restoredPath = join(f.root, "restored.sqlite3");
    const grant = f.approve(f.request("read"), "until-revoked");
    const read = f.command({ operation: "read", ...f.imported, grantId: grant.id });
    f.execute(read, f.first.actor);
    const manifest = await createControllerBackup(f.store, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") });
    expect(manifest.database.schemaVersion).toBe(61);
    expect(readdirSync(backup).sort()).toEqual(["attachments", "manifest.json", "state.sqlite3"]);
    for (const file of ["state.sqlite3", "manifest.json"]) {
      const bytes = readFileSync(join(backup, file));
      // Values, the Vault key and every bearer (stored only as verifiers) stay out of the backup.
      for (const value of ["FAKE_DEV_KEY_NAME", "FAKE_DEV_ONLY_VALUE_987654321", f.key.toString("hex"), f.installationToken, f.first.token, f.second.token]) {
        expect(bytes.includes(Buffer.from(value))).toBe(false);
      }
    }
    restoreControllerBackup(backup, restoredPath);
    expect(()=>new SqliteStateStore(restoredPath)).toThrow(/security_fence/);
    await resumeFixtureSecurity(restoredPath);
    const restored = new SqliteStateStore(restoredPath);
    try {
      expect(restored.devVault.load(f.project.id)).toEqual(f.store.devVault.load(f.project.id));
      const now = new Date(Date.now() + 1000).toISOString();
      const identity = new IdentityService(restored, () => now, undefined, undefined, new AuthenticationService(restored));
      const boundary = () => controllerRestoreBoundary(restoredPath).createdAt;
      const vaultOf = (port: VaultIdentity, key = f.key) => new DevVaultService(restored.devVault, { key: () => key }, port, f.verifier, () => now, undefined, boundary);
      // The restored image holds no owner and no owner session: none was ever written at this schema.
      expect(restored.listPrincipals("owner")).toEqual([]);
      // The historical owner path is reached only through the isolated stand-in; the controller's composition refuses it.
      const vault = vaultOf(retiredOwnerAuthority(identity, f.owner, () => true)), product = vaultOf(identity);
      const cmd = f.command({ operation: "read", ...f.imported });
      expect(() => vault.execute({ command: cmd }, f.owner)).toThrow("vault_denied");
      // A proof issued before the restore boundary never authorizes after it.
      expect(() => vault.execute({ command: cmd, proof: f.proof(cmd) }, f.owner)).toThrow("vault_denied");
      // The agent's pre-restore grant and its retained plaintext receipt are fenced off.
      expect(() => vault.execute({ command: read }, f.first.actor)).toThrow("vault_denied");
      expect(() => vault.execute({ command: { ...read, operationId: randomUUID() } }, f.first.actor)).toThrow("vault_denied");
      expect(vault.execute({ command: cmd, proof: f.proof(cmd, f.owner, now) }, f.owner).result)
        .toMatchObject({ environment: { FAKE_DEV_KEY_NAME: "FAKE_DEV_ONLY_VALUE_987654321" } });
      expect(() => product.execute({ command: cmd, proof: f.proof(cmd, f.owner, now) }, f.owner)).toThrow("vault_denied");
      const wrong = vaultOf(retiredOwnerAuthority(identity, f.owner, () => true), Buffer.alloc(32));
      expect(() => wrong.execute({ command: cmd, proof: f.proof(cmd, f.owner, now) }, f.owner)).toThrow("vault_unavailable");
    } finally { restored.close(); }
  });
});

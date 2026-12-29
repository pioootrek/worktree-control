import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { DevVaultService } from "@/server/modules/dev-vault";
import { resumeFixtureSecurity } from "./fixtures/protected-security";
import { SqliteStateStore } from "./index";
import { addRegistration } from "../../../../tests/support/stored-state";

const NAME = "FAKE_DEV_KEY_NAME", VALUE = "FAKE_DEV_ONLY_VALUE_987654321";
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dev-vault-"));
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  cleanups.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const register = (name: string, port: number) => addRegistration(store, { name, repositoryPath: join(root, name), port, executable: "node", args: ["dev"] }).id;
  const first = register("first", 3987), second = register("second", 3988), key = randomBytes(32);
  const vault = new DevVaultService(store.devVault, { key: () => key });
  const writer = { actorId: "installation", commit() {} };
  return { root, store, first, second, key, vault, writer, entry: vault.import(first, "app", { [NAME]: VALUE }, writer) };
}

describe("vault SQLite atomicity and backup", () => {
  it("rejects a stale version, a second first write and an unknown registration", () => {
    const { store, first, second } = fixture(), row = store.devVault.load(first)!;
    expect(store.devVault.commit(first, row.version, row.ciphertext)).toBe(true);
    expect(store.devVault.commit(first, row.version, "stale")).toBe(false);
    expect(store.devVault.commit(first, 0, "again")).toBe(false);
    expect(store.devVault.commit("unknown", 0, "x")).toBe(false);
    expect(store.devVault.load(first)).toEqual({ version: row.version + 1, ciphertext: row.ciphertext });
    expect(store.devVault.load(second)).toBeNull();
    expect(store.devVault.registrations()).toEqual([first]);
  });

  it("replaces every vault or none", () => {
    const { store, first, second, vault, writer } = fixture();
    vault.import(second, "other", { FAKE: "x" }, writer);
    const before = [first, second].map(id => store.devVault.load(id));
    const ciphertext = "replaced".repeat(8);
    const replacement = (projectId: string, expectedVersion: number) => ({ projectId, expectedVersion, ciphertext });
    expect(store.devVault.replace([replacement(first, 1), replacement(second, 9)])).toBe(false);
    expect([first, second].map(id => store.devVault.load(id))).toEqual(before);
    expect(store.devVault.replace([replacement(first, 1), replacement(second, 1)])).toBe(true);
    expect([first, second].map(id => store.devVault.load(id))).toEqual([{ version: 2, ciphertext }, { version: 2, ciphertext }]);
  });

  it("moves the stored vaults to a new key, and the old one opens nothing afterwards", () => {
    const { store, first, second, key, vault, writer, entry } = fixture(), next = randomBytes(32);
    vault.import(second, "other", { FAKE: "x" }, writer);
    expect(new DevVaultService(store.devVault, { key: () => next }, { key: () => key }).recoverKey(writer)).toEqual({ recovered: 2, current: 0, unreadable: 0 });
    expect(new DevVaultService(store.devVault, { key: () => next }).read(first, entry.entryId)).toMatchObject({ revision: 1, values: { [NAME]: VALUE } });
    for (const id of [first, second]) expect(() => vault.list(id)).toThrow("vault_unreadable");
  });

  it("roundtrips encrypted state through full backup and restore without a key, a name or a value", async () => {
    const { root, store, first, key, entry } = fixture();
    const backup = join(root, "backup"), restoredPath = join(root, "restored.sqlite3");
    const manifest = await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: join(root, "attachments") });
    expect(manifest.database.schemaVersion).toBe(64);
    expect(readdirSync(backup).sort()).toEqual(["attachments", "manifest.json", "state.sqlite3"]);
    for (const file of ["state.sqlite3", "manifest.json"]) {
      const bytes = readFileSync(join(backup, file));
      for (const value of [NAME, VALUE, key.toString("hex"), key.toString("base64")]) expect(bytes.includes(Buffer.from(value))).toBe(false);
      expect(bytes.includes(key)).toBe(false);
    }
    restoreControllerBackup(backup, restoredPath);
    expect(() => new SqliteStateStore(restoredPath)).toThrow(/security_fence/);
    await resumeFixtureSecurity(restoredPath);
    const restored = new SqliteStateStore(restoredPath);
    try {
      expect(restored.devVault.load(first)).toEqual(store.devVault.load(first));
      expect(new DevVaultService(restored.devVault, { key: () => key }).read(first, entry.entryId).values).toEqual({ [NAME]: VALUE });
      expect(() => new DevVaultService(restored.devVault, { key: () => Buffer.alloc(32) }).read(first, entry.entryId)).toThrow("vault_unreadable");
    } finally { restored.close(); }
  });
});

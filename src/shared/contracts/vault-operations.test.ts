import { describe, expect, it } from "vitest";
import { importedVaultValues, parseVaultInput, VAULT_INVALID_DOTENV, VAULT_INVALID_INPUT, vaultOperationIds, type VaultOperationId } from "./vault-operations";
import { decodeVaultResult } from "./vault-results";

const registrationId = "11111111-1111-4111-8111-111111111111", entryId = "22222222-2222-4222-8222-222222222222";
const SECRET = "FAKE_DEV_ONLY_VALUE_987654321";
const refusal = (id: VaultOperationId, input: unknown) => { try { parseVaultInput(id, input); } catch (error) { return (error as Error).message; } throw new Error("accepted"); };

describe("Vault inputs", () => {
  it("accepts one import source and gives its variables", () => {
    expect(importedVaultValues(parseVaultInput("vault.import", { registrationId, name: "app", dotenv: "B=2\nA=1" }))).toEqual({ A: "1", B: "2" });
    expect(importedVaultValues(parseVaultInput("vault.import", { registrationId, name: "app", values: { A: "$x 'y' \"z\"" } }))).toEqual({ A: "$x 'y' \"z\"" });
    for (const source of [{}, { dotenv: "A=1", values: { A: "1" } }, { values: {} }, { values: { A: null } }, { values: { PATH: "x" } }, { values: { STAGE: "prod" } }]) {
      expect(refusal("vault.import", { registrationId, name: "app", ...source })).toBe(VAULT_INVALID_INPUT);
    }
  });

  it("accepts a rename, a patch or both", () => {
    const base = { registrationId, entryId, expectedRevision: 2 };
    expect(parseVaultInput("vault.update", { ...base, values: { A: "1", B: null } })).toEqual({ ...base, values: { A: "1", B: null } });
    expect(parseVaultInput("vault.update", { ...base, name: "x", expectedMappingVersion: 3 })).toMatchObject({ name: "x", expectedMappingVersion: 3 });
    // A name that may no longer be written can still be removed.
    expect(parseVaultInput("vault.update", { ...base, values: { PORT: null } }).values).toEqual({ PORT: null });
    for (const input of [base, { ...base, values: {} }, { ...base, expectedRevision: 0, name: "x" }, { ...base, name: "two words" }, { ...base, dotenv: "A=1" }]) {
      expect(refusal("vault.update", input)).toBe(VAULT_INVALID_INPUT);
    }
  });

  it("refuses the retired fields of grants, proofs and projects", () => {
    for (const extra of [{ grantId: entryId }, { proof: {} }, { projectId: registrationId }, { environment: "DEV" }, { operationId: entryId }]) {
      expect(refusal("vault.read", { registrationId, entryId, ...extra })).toBe(VAULT_INVALID_INPUT);
    }
    expect(refusal("vault.recover_key", { registrationId })).toBe(VAULT_INVALID_INPUT);
    expect(vaultOperationIds).toEqual(["vault.import", "vault.update", "vault.list", "vault.read", "vault.audit", "vault.recover_key"]);
  });

  it("never repeats a name or a value in an error", () => {
    expect(refusal("vault.import", { registrationId, name: "app", dotenv: `${SECRET}` })).toBe(VAULT_INVALID_DOTENV);
    expect(refusal("vault.import", { registrationId, name: "app", values: { [SECRET]: `${SECRET}\n` } })).toBe(VAULT_INVALID_INPUT);
    expect(refusal("vault.import", Object.defineProperty({}, SECRET, { enumerable: true, get() { throw new Error(SECRET); } }))).toBe(VAULT_INVALID_INPUT);
  });
});

describe("Vault results", () => {
  const at = "2026-12-24T10:00:00.000Z", metadata = { entryId, name: "app", revision: 1, createdAt: at, updatedAt: at };

  it("releases values from vault.read alone", () => {
    expect(decodeVaultResult("vault.read", { registrationId, ...metadata, values: { A: SECRET } }).values).toEqual({ A: SECRET });
    expect(decodeVaultResult("vault.list", { registrationId, entries: [{ ...metadata, variableNames: ["A"] }] }).entries).toHaveLength(1);
    expect(() => decodeVaultResult("vault.list", { registrationId, entries: [{ ...metadata, variableNames: ["A"], values: { A: SECRET } }] })).toThrow("malformed_result");
    expect(() => decodeVaultResult("vault.update", { registrationId, entryId, name: "app", revision: 2, values: { A: SECRET } })).toThrow("malformed_result");
  });

  it("closes the audit event", () => {
    const event = { at, operation: "vault.update", actor: { kind: "account", accountId: "a" }, entryId };
    expect(decodeVaultResult("vault.audit", { registrationId, events: [event, { ...event, operation: "inspect-request", actor: { kind: "operator" }, entryId: null }] }).events).toHaveLength(2);
    for (const extra of [{ grantId: "g" }, { value: SECRET }, { actor: { kind: "account" } }, { actor: { kind: "operator", accountId: "a" } }]) {
      expect(() => decodeVaultResult("vault.audit", { registrationId, events: [{ ...event, ...extra }] })).toThrow("malformed_result");
    }
  });
});

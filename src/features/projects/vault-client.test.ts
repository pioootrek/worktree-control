import { afterEach, describe, expect, it, vi } from "vitest";

import { VAULT_BODY_BYTES } from "@/shared/contracts/vault-operations";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { isVaultMutationId, vaultOperation } from "./project-reads-client";

// The Vault operations (D3-9) on `/api/operations/<id>`: keys, single sending and the checked answer. Every value is synthetic.
const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const installation: OperationCredential = { kind: "installation", token: INSTALLATION_TOKEN };
const AT = "2026-12-24T10:00:00.000Z";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
function stub(answer: () => Response) {
  const fetch = vi.fn((_path: string, _init: RequestInit) => Promise.resolve(answer()));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
};
afterEach(() => vi.unstubAllGlobals());

const receipt = (change: object = {}) => ({ registrationId: "web", entryId: "e1", name: "local", revision: 4, ...change });
const update = { registrationId: "web", entryId: "e1", expectedRevision: 3, values: { API_KEY: "FAKE_KEY", OLD: null } };

describe("vaultOperation", () => {
  it("knows its three writes", () => {
    for (const operation of ["vault.import", "vault.update", "vault.recover_key"]) expect(isVaultMutationId(operation)).toBe(true);
    for (const operation of ["vault.list", "vault.read", "vault.audit", "__proto__", null]) expect(isVaultMutationId(operation)).toBe(false);
  });

  it("sends an update once with its key and gives back the checked receipt", async () => {
    const fetch = stub(() => json(200, receipt()));
    expect(await vaultOperation(installation, "vault.update", update, { idempotencyKey: "k1" })).toEqual(receipt());
    expect(fetch).toHaveBeenCalledTimes(1);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/vault.update");
    expect(new Headers(init.headers).get("idempotency-key")).toBe("k1");
    expect(JSON.parse(String(init.body))).toEqual(update);
  });

  it("lets values take more room than other writes, and refuses the rest without a request", async () => {
    const values = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`V${index}`, "\"".repeat(4_500)]));
    const fetch = stub(() => json(200, receipt({ revision: 1 })));
    expect((await vaultOperation(installation, "vault.import", { registrationId: "web", name: "local", values })).revision).toBe(1);
    expect(new TextEncoder().encode(String(fetch.mock.calls[0]![1].body)).byteLength).toBeGreaterThan(64 * 1024);
    fetch.mockClear();
    const reasonOf = async (...call: Parameters<typeof vaultOperation>) => (await failureOf(vaultOperation(...call))).reason;
    const huge = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`V${index}`, "x".repeat(VAULT_BODY_BYTES / 32)]));
    expect(await reasonOf(installation, "vault.import", { registrationId: "web", name: "local", values: huge })).toBe("request_too_large");
    expect(await reasonOf(installation, "vault.import", { registrationId: "web", name: "local", values: { PATH: "/bin" } })).toBe("invalid_input");
    expect(await reasonOf(installation, "vault.update", { ...update, idempotencyKey: "k1" })).toBe("invalid_input");
    expect(await reasonOf(installation, "vault.read", { registrationId: "web", entryId: "e1" }, { idempotencyKey: "k1" })).toBe("invalid_idempotency_key");
    expect(await reasonOf(installation, "vault.delete" as never, {})).toBe("unknown_operation");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a read's answer about another registration or entry", async () => {
    const entry = { registrationId: "web", entryId: "e1", name: "local", revision: 1, createdAt: AT, updatedAt: AT, values: { API_KEY: "FAKE_KEY" } };
    for (const change of [{ registrationId: "other" }, { entryId: "e2" }]) {
      stub(() => json(200, { ...entry, ...change }));
      expect((await failureOf(vaultOperation(installation, "vault.read", { registrationId: "web", entryId: "e1" }))).reason).toBe("mismatched_response");
    }
    stub(() => json(200, entry));
    expect((await vaultOperation(installation, "vault.read", { registrationId: "web", entryId: "e1" })).values).toEqual({ API_KEY: "FAKE_KEY" });
    stub(() => json(200, { ...entry, ciphertext: "FAKE_LEAK" }));
    const malformed = await failureOf(vaultOperation(installation, "vault.read", { registrationId: "web", entryId: "e1" }));
    expect(malformed.reason).toBe("malformed_response");
    expect(JSON.stringify(malformed) + malformed.message).not.toContain("FAKE_");
  });

  it("reports a sent write whose receipt cannot be trusted as an unknown effect, and never repeats it", async () => {
    for (const [operation, input, answer] of [
      ["vault.update", update, receipt({ revision: 5 })],
      ["vault.update", update, receipt({ entryId: "e2" })],
      ["vault.update", { ...update, name: "renamed" }, receipt()],
      ["vault.import", { registrationId: "web", name: "local", values: { A: "1" } }, receipt({ revision: 2 })],
      ["vault.import", { registrationId: "web", name: "other", values: { A: "1" } }, receipt({ revision: 1 })],
    ] as const) {
      const fetch = stub(() => json(200, answer));
      expect(await failureOf(vaultOperation(installation, operation, input, { idempotencyKey: "k1" }))).toMatchObject({ reason: "mismatched_response", effect: "unknown" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("recovers the installation's key without naming a registration", async () => {
    const counts = { recovered: 2, current: 1, unreadable: 0 };
    stub(() => json(200, counts));
    expect(await vaultOperation(installation, "vault.recover_key", {}, { idempotencyKey: "k1" })).toEqual(counts);
  });
});

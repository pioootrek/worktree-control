import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { VAULT_AUDIT_MAX_EVENTS } from "@/shared/contracts/vault-results";
import { canonicalJson, DevVaultCipher, DevVaultError, DevVaultService, type DevVaultKeyProvider, type DevVaultStore } from "./index";

const REG = "11111111-1111-4111-8111-111111111111", OTHER = "22222222-2222-4222-8222-222222222222";
const VALUE = "FAKE_DEV_ONLY_VALUE_987654321";

/** The store's contract in memory: a compare-and-swap of one row or of all of them. */
function memoryStore() {
  const rows = new Map<string, { version: number; ciphertext: string }>();
  const swap = (id: string, version: number, ciphertext: string) => {
    if ((rows.get(id)?.version ?? 0) !== version) return false;
    rows.set(id, { version: version + 1, ciphertext });
    return true;
  };
  const store: DevVaultStore = {
    load: id => rows.get(id) ?? null, registrations: () => [...rows.keys()].sort(), commit: swap,
    replace: list => list.every(({ projectId, expectedVersion }) => rows.get(projectId)?.version === expectedVersion)
      && list.every(({ projectId, expectedVersion, ciphertext }) => swap(projectId, expectedVersion, ciphertext)),
  };
  return { rows, store };
}

function fixture() {
  const { rows, store } = memoryStore();
  let current: Buffer | null = randomBytes(32), previous: Buffer | null = null, clock = Date.parse("2026-12-24T10:00:00.000Z");
  const provider = (key: () => Buffer | null): DevVaultKeyProvider => ({ key() { const value = key(); if (!value) throw new Error("/secret/path"); return value; } });
  const service = new DevVaultService(store, provider(() => current), provider(() => previous), () => new Date(clock += 1000).toISOString());
  const commits: string[] = [];
  const writer = (label = "write") => ({ actorId: "account:a", commit: () => { commits.push(label); } });
  return {
    rows, store, service, commits, writer,
    get key() { return current!; },
    keys(next: Buffer | null, old: Buffer | null) { current = next; previous = old; },
    add: (name = "app", values: Record<string, string> = { FAKE_NAME: VALUE }, registration = REG) => service.import(registration, name, values, writer()),
    state: (registration = REG, key = current!) => {
      const row = rows.get(registration)!;
      return new DevVaultCipher({ key: () => key }).open<Record<string, unknown>>(row.ciphertext, registration, "state", row.version);
    },
  };
}

const code = (action: () => unknown) => {
  try { action(); } catch (error) { expect(error).toBeInstanceOf(DevVaultError); return (error as DevVaultError).message; }
  throw new Error("expected a refusal");
};

describe("DEV Vault service", () => {
  it("imports, lists, reads and updates an entry, and keeps the values encrypted", () => {
    const f = fixture(), { entryId } = f.add("app", { FAKE_B: VALUE, FAKE_A: "one" });
    expect(f.service.list(REG)).toEqual([{ entryId, name: "app", revision: 1, createdAt: "2026-12-24T10:00:01.000Z", updatedAt: "2026-12-24T10:00:01.000Z", variableNames: ["FAKE_A", "FAKE_B"] }]);
    expect(f.service.configurationEntries(REG)).toEqual([{ name: "app", revision: 1 }]);
    expect(f.service.update(REG, entryId, 1, { values: { FAKE_A: null, FAKE_C: "$literal 'x'" } }, f.writer())).toEqual({ entryId, name: "app", revision: 2 });
    expect(f.service.read(REG, entryId)).toMatchObject({ revision: 2, values: { FAKE_B: VALUE, FAKE_C: "$literal 'x'" } });
    expect(f.service.update(REG, entryId, 2, { name: "renamed" }, f.writer())).toEqual({ entryId, name: "renamed", revision: 3 });
    expect(f.service.read(REG, entryId).values).toEqual({ FAKE_B: VALUE, FAKE_C: "$literal 'x'" });
    const raw = Buffer.from(f.rows.get(REG)!.ciphertext, "base64").toString("latin1");
    for (const text of ["FAKE_B", VALUE, "renamed"]) expect(raw).not.toContain(text);
    expect(f.service.list(OTHER)).toEqual([]);
  });

  it("empties an entry when its last variable is removed", () => {
    const f = fixture(), { entryId } = f.add();
    f.service.update(REG, entryId, 1, { values: { FAKE_NAME: null } }, f.writer());
    expect(f.service.read(REG, entryId).values).toEqual({});
  });

  it("refuses before the commit point and changes nothing", () => {
    const f = fixture(), first = f.add("app"), second = f.add("other");
    const before = f.rows.get(REG), count = f.commits.length;
    expect(code(() => f.add("app"))).toBe("vault_name_taken");
    expect(code(() => f.service.update(REG, second.entryId, 1, { name: "app" }, f.writer()))).toBe("vault_name_taken");
    expect(code(() => f.service.update(REG, first.entryId, 2, { name: "x" }, f.writer()))).toBe("vault_revision_conflict");
    expect(code(() => f.service.update(REG, randomUUID(), 1, { name: "x" }, f.writer()))).toBe("vault_entry_not_found");
    expect(code(() => f.service.read(OTHER, first.entryId))).toBe("vault_entry_not_found");
    const many = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`FAKE_${i}`, "x"]));
    expect(code(() => f.service.update(REG, first.entryId, 1, { values: many }, f.writer()))).toBe("vault_limit");
    expect(code(() => f.add("big", Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`FAKE_${i}`, "x".repeat(8000)]))))).toBe("vault_limit");
    expect(f.rows.get(REG)).toEqual(before);
    for (let i = 2; i < 16; i++) f.add(`entry-${i}`);
    expect(code(() => f.add("one-too-many"))).toBe("vault_limit");
    expect(f.commits).toHaveLength(count + 14);
  });

  it("commits once, after every check and before the store writes", () => {
    const f = fixture();
    f.service.import(REG, "app", { FAKE: "x" }, { actorId: "installation", commit: () => { expect(f.rows.size).toBe(0); f.commits.push("only"); } });
    expect(f.commits).toEqual(["only"]);
    const refused = new Error("denied");
    expect(() => f.service.import(REG, "b", { FAKE: "x" }, { actorId: "installation", commit() { throw refused; } })).toThrow(refused);
    expect(f.service.list(REG)).toHaveLength(1);
  });

  it("binds the state and each entry to the registration, the entry and the revision", () => {
    const f = fixture(), { entryId } = f.add();
    const row = f.rows.get(REG)!, cipher = new DevVaultCipher({ key: () => f.key });
    f.rows.set(OTHER, row);
    expect(code(() => f.service.list(OTHER))).toBe("vault_unreadable");
    f.rows.set(REG, { ...row, version: row.version + 1 });
    expect(code(() => f.service.list(REG))).toBe("vault_unreadable");
    const { payload } = cipher.open<{ profiles: { payload: string }[] }>(row.ciphertext, REG, "state", 1).profiles[0];
    expect(cipher.open(payload, REG, entryId, 1)).toEqual({ FAKE_NAME: VALUE });
    for (const [registration, id, revision] of [[OTHER, entryId, 1], [REG, "other", 1], [REG, entryId, 2]] as const) {
      expect(() => cipher.open(payload, registration, id, revision)).toThrow("vault_unavailable");
    }
    expect(cipher.seal("x", REG, entryId, 1), "a nonce is never reused").not.toBe(cipher.seal("x", REG, entryId, 1));
    // The AAD's text itself, as every stored vault was sealed with it.
    expect(canonicalJson(["wtc-dev-vault-v1", REG, "state", 1])).toBe(`["wtc-dev-vault-v1","${REG}","state",1]`);
    expect(canonicalJson({ b: 1, a: [null, undefined, "ż"], c: undefined })).toBe("{\"a\":[null,null,\"ż\"],\"b\":1}");
  });

  it("answers a missing key and a foreign key with codes that name neither a path nor a value", () => {
    const f = fixture(), { entryId } = f.add();
    f.keys(null, null);
    for (const action of [() => f.service.list(REG), () => f.service.read(REG, entryId), () => f.service.audit(REG), () => f.add("x")]) {
      expect(code(action)).toBe("vault_unavailable");
    }
    // `config.read` of a registration without a vault needs no key, and with one it still answers.
    expect(f.service.configurationEntries(OTHER)).toEqual([]);
    expect(f.service.configurationEntries(REG)).toBeNull();
    f.keys(randomBytes(32), null);
    expect(code(() => f.service.read(REG, entryId))).toBe("vault_unreadable");
    expect(f.service.configurationEntries(REG)).toBeNull();
  });

  it("records writes only, newest first and bounded", () => {
    const f = fixture(), { entryId } = f.add();
    f.service.read(REG, entryId);
    f.service.update(REG, entryId, 1, { name: "renamed" }, { ...f.writer(), actorId: "operator" });
    expect(f.service.audit(REG)).toEqual([
      { at: "2026-12-24T10:00:02.000Z", operation: "vault.update", actorId: "operator", entryId },
      { at: "2026-12-24T10:00:01.000Z", operation: "vault.import", actorId: "account:a", entryId },
    ]);
    for (let revision = 2; revision < 150; revision++) f.service.update(REG, entryId, revision, { name: `n${revision}` }, f.writer());
    expect(f.service.audit(REG)).toHaveLength(VAULT_AUDIT_MAX_EVENTS);
  });
});

/** The state as the service before D3-9 sealed it: unnamed profiles, an approved grant and a receipt with values. */
function legacy(f: ReturnType<typeof fixture>, registration = REG) {
  const cipher = new DevVaultCipher({ key: () => f.key }), id = randomUUID(), at = "2026-10-27T12:00:00.000Z";
  const environment = { FAKE_NAME: VALUE };
  const state = {
    profiles: [{ id, revision: 3, payload: cipher.seal(environment, registration, id, 3), createdAt: at, updatedAt: at }],
    requests: [{ id: "request", agentId: "agent", credentialId: "credential", profileId: id, revision: 3, permission: "write", proposal: { FAKE_PROPOSED: "FAKE_PROPOSAL" }, status: "approved", createdAt: at, expiresAt: at }],
    grants: [{ id: "grant", requestId: "request", lifetime: "until-revoked", createdAt: at, expiresAt: null, revokedAt: null, consumedBy: null }],
    receipts: [{ principalId: "agent", credentialId: "credential", command: { operation: "read" }, result: { environment }, createdAt: at }],
    audit: [{ operation: "import", actorId: "33333333-3333-4333-8333-333333333333", at, profileId: id }, { operation: "approve", actorId: "33333333-3333-4333-8333-333333333333", at, requestId: "request" }],
  };
  f.rows.set(registration, { version: 7, ciphertext: cipher.seal(state, registration, "state", 7) });
  return { id, state };
}

describe("a vault stored before D3-9", () => {
  it("keeps its entries, IDs, revisions and history, and names an entry by its ID until it is renamed", () => {
    const f = fixture(), { id } = legacy(f);
    expect(f.service.configurationEntries(REG)).toEqual([{ name: id, revision: 3 }]);
    expect(f.service.read(REG, id)).toMatchObject({ entryId: id, name: id, revision: 3, values: { FAKE_NAME: VALUE } });
    expect(f.service.audit(REG).map(({ operation, entryId }) => [operation, entryId])).toEqual([["approve", null], ["import", id]]);
    expect(f.service.update(REG, id, 3, { name: "app" }, f.writer())).toEqual({ entryId: id, name: "app", revision: 4 });
    expect(f.service.audit(REG).map(event => event.operation)).toEqual(["vault.update", "approve", "import"]);
  });

  it("never shows its requests, grants and receipts, and drops them with the next write", () => {
    const f = fixture(), { id } = legacy(f);
    const answers = JSON.stringify([f.service.list(REG), f.service.audit(REG), f.service.configurationEntries(REG)]);
    for (const text of ["grant", "FAKE_PROPOSED", "FAKE_PROPOSAL", VALUE, "credential"]) expect(answers).not.toContain(text);
    expect(Object.keys(f.state()).sort()).toEqual(["audit", "grants", "profiles", "receipts", "requests"]);
    f.service.update(REG, id, 3, { values: { FAKE_OTHER: "x" } }, f.writer());
    expect(Object.keys(f.state()).sort()).toEqual(["audit", "profiles"]);
  });
});

describe("key recovery", () => {
  it("moves every vault to the current key without changing an entry, and drops old grants", () => {
    const f = fixture(), { id } = legacy(f), other = f.add("other", { FAKE_OTHER: "y" }, OTHER), old = f.key, next = randomBytes(32);
    f.keys(next, old);
    expect(code(() => f.service.read(REG, id))).toBe("vault_unreadable");
    const before = [...f.rows.values()];
    const writer = { actorId: "operator", commit: () => { expect([...f.rows.values()], "nothing is written before the commit point").toEqual(before); f.commits.push("recover"); } };
    expect(f.service.recoverKey(writer)).toEqual({ recovered: 2, current: 0, unreadable: 0 });
    expect(f.commits.filter(label => label === "recover")).toHaveLength(1);
    f.keys(next, null);
    expect(f.service.read(REG, id)).toMatchObject({ entryId: id, revision: 3, values: { FAKE_NAME: VALUE } });
    expect(f.service.read(OTHER, other.entryId)).toMatchObject({ name: "other", revision: 1, values: { FAKE_OTHER: "y" } });
    expect(Object.keys(f.state()).sort()).toEqual(["audit", "profiles"]);
    expect(f.service.audit(REG)[0]).toMatchObject({ operation: "vault.recover_key", entryId: null });
    for (const registration of [REG, OTHER]) expect(() => f.state(registration, old)).toThrow("vault_unavailable");
  });

  it("is safe to repeat", () => {
    const f = fixture(); f.add();
    const old = f.key, next = randomBytes(32);
    f.keys(next, old);
    f.service.recoverKey(f.writer());
    const row = f.rows.get(REG);
    expect(f.service.recoverKey(f.writer())).toEqual({ recovered: 0, current: 1, unreadable: 0 });
    expect(f.rows.get(REG)).toEqual(row);
  });

  it("leaves a vault that neither key opens untouched and counts it", () => {
    const f = fixture(); f.add("lost", { FAKE: "x" }, OTHER);
    const lost = f.rows.get(OTHER), old = randomBytes(32);
    f.keys(old, null); f.add();
    f.keys(randomBytes(32), old);
    expect(f.service.recoverKey(f.writer())).toEqual({ recovered: 1, current: 0, unreadable: 1 });
    expect(f.rows.get(OTHER)).toEqual(lost);
  });

  it("fails on a store fault instead of counting it as an unreadable vault", () => {
    const f = fixture(); f.add();
    const before = f.rows.get(REG), commits = f.commits.length;
    f.keys(randomBytes(32), f.key);
    f.store.load = () => { throw new Error("store fault"); };
    expect(() => f.service.recoverKey(f.writer())).toThrow("store fault");
    expect(f.rows.get(REG)).toEqual(before);
    expect(f.commits).toHaveLength(commits);
  });

  it("needs both keys, and different ones, before it begins", () => {
    const f = fixture(); f.add();
    const key = f.key, before = f.rows.get(REG), commits = f.commits.length;
    expect(code(() => f.service.recoverKey(f.writer()))).toBe("vault_recovery_key_unavailable");
    f.keys(key, Buffer.from(key));
    expect(code(() => f.service.recoverKey(f.writer()))).toBe("vault_recovery_key_unchanged");
    f.keys(null, key);
    expect(code(() => f.service.recoverKey(f.writer()))).toBe("vault_unavailable");
    expect(f.rows.get(REG)).toEqual(before);
    expect(f.commits).toHaveLength(commits);
  });

  it("changes no vault when its write is refused as a whole", () => {
    const f = fixture(); f.add(); f.add("other", { FAKE: "x" }, OTHER);
    const before = new Map(f.rows), old = f.key;
    f.keys(randomBytes(32), old);
    f.store.replace = () => false;
    expect(code(() => f.service.recoverKey(f.writer()))).toBe("vault_conflict");
    expect(new Map(f.rows)).toEqual(before);
    f.keys(old, null);
    expect(f.service.list(OTHER)).toHaveLength(1);
  });
});

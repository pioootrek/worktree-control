import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syntheticRuntimeAuthority } from "@/server/scoped-runtime-authority-fixture";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { SqliteStateStore } from "./sqlite-state-store";
import { addRegistration } from "../../../../tests/support/stored-state";

// The stored runtime delegations and credential ceilings of earlier releases.
// Nothing decides a caller by them any more; the explicit upgrade still reads
// and revokes them, so their writers keep the revision and atomicity rules.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-access-queries-")); roots.push(root);
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  const clock = () => "2026-10-28T12:00:00.000Z";
  const authority = syntheticRuntimeAuthority(store, clock);
  const add = (name: string, port: number) => addRegistration(store, { name, repositoryPath: `/code/${name}`, port, executable: "pnpm", args: ["run", "dev"] });
  const a = add("alpha", 3401), b = add("beta", 3402), agent = authority.agent();
  const delegate = (projectId: string, actions: RuntimeAction[], expectedRevision = 0) => authority.delegate({ principalId: agent.id, projectId, actions, expectedRevision });
  const issue = (projects: Array<{ projectId: string; actions: RuntimeAction[] }>, expiresAt?: string) =>
    authority.issue({ principalId: agent.id, label: "runtime", projects, ...(expiresAt ? { expiresAt } : {}) });
  const database = (store as unknown as { database: { prepare(sql: string): { get(): unknown } } }).database;
  const audits = () => (database.prepare("SELECT count(*) AS n FROM controller_audit_events").get() as { n: number }).n;
  return { store, authority, a, b, agent, delegate, issue, audits, clock };
}

const all: RuntimeAction[] = ["projects:read", "claims:manage", "runtime:control"];

describe("stored runtime delegations and credential ceilings", () => {
  it("refuses a stale or skipped delegation revision, writes nothing and keeps the tombstone and the ceiling", () => {
    const f = fixture();
    f.delegate(f.a.id, all);
    const issued = f.issue([{ projectId: f.a.id, actions: all }]);
    const current = f.store.getRuntimeDelegation(f.agent.id, f.a.id)!, audits = f.audits();
    expect(f.store.saveRuntimeDelegation({ ...current, revision: 1, updatedAt: f.clock(), revokedAt: f.clock() }, 0, "test")).toBe(false);
    expect(f.store.saveRuntimeDelegation({ ...current, actions: ["projects:read"], revision: 1 }, 0, "test")).toBe(false);
    expect(f.store.saveRuntimeDelegation({ ...current, actions: ["projects:read"], revision: 3 }, 1, "test")).toBe(false);
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toEqual(current);
    expect(f.audits()).toBe(audits);
    const tombstone = f.authority.revokeDelegation({ principalId: f.agent.id, projectId: f.a.id, expectedRevision: 1 });
    expect(tombstone).toMatchObject({ revision: 2, revokedAt: expect.any(String) });
    expect(f.store.listRuntimeDelegations(f.agent.id)).toEqual([tombstone]);
    expect(f.store.listRuntimeCredentialScopes(issued.credential.id)).toMatchObject([{ projectId: f.a.id, actions: all }]);
    // Disabling the sponsor does not rewrite the delegation.
    f.delegate(f.a.id, ["projects:read"], 2);
    const sponsored = f.store.getRuntimeDelegation(f.agent.id, f.a.id)!;
    f.authority.disableSponsor();
    expect(f.store.getPrincipal(f.authority.sponsor.id)?.status).toBe("revoked");
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toEqual(sponsored);
    f.store.close();
  });

  it("rotates atomically and never twice", () => {
    const f = fixture(), expiry = "2026-10-28T13:00:00.000Z";
    f.delegate(f.a.id, all); f.delegate(f.b.id, all);
    const issued = f.issue([{ projectId: f.a.id, actions: all }, { projectId: f.b.id, actions: ["projects:read"] }], expiry);
    const rotated = f.authority.rotate({ credentialId: issued.credential.id, projects: [{ projectId: f.a.id, actions: ["projects:read", "claims:manage"] }] });
    expect(rotated).toMatchObject({ replacedCredentialId: issued.credential.id, credential: { expiresAt: expiry, label: "runtime" } });
    expect(f.store.getCredentialForAuthentication(issued.credential.id)).toMatchObject({ status: "revoked", revokedAt: expect.any(String) });
    expect(rotated.credential.id).not.toBe(issued.credential.id);
    expect(f.store.listRuntimeCredentialScopes(rotated.credential.id)).toMatchObject([{ projectId: f.a.id, actions: ["projects:read", "claims:manage"] }]);
    const again = f.authority.credentialRecord(f.agent.id, "again", expiry);
    expect(f.store.rotateScopedCredential(issued.credential.id, f.clock(), again.record,
      [{ credentialId: again.record.id, projectId: f.a.id, actions: ["projects:read"], createdAt: f.clock() }], "test")).toBe(false);
    expect(f.store.getCredentialForAuthentication(again.record.id)).toBeNull();
    expect(f.store.listRuntimeCredentialScopes(again.record.id)).toEqual([]);
    f.store.close();
  });

  it("deletes delegations and ceilings with the registration", () => {
    const f = fixture();
    f.delegate(f.a.id, all);
    const issued = f.issue([{ projectId: f.a.id, actions: all }]);
    f.store.removeProject(f.a.id, "test");
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toBeNull();
    expect(f.store.listRuntimeCredentialScopes(issued.credential.id)).toEqual([]);
    f.store.close();
  });
});

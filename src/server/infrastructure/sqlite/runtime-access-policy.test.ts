import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IdentityError, IdentityService, type AuthenticatedPrincipal } from "@/server/modules/identity";
import { legacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import { syntheticRuntimeAuthority } from "@/server/scoped-runtime-authority-fixture";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { SqliteStateStore } from "./sqlite-state-store";

// Real SQLite and the real IdentityService: every decision re-reads persisted
// credential, agent, delegation, credential ceiling and sponsor state.
//
// No live issuer of runtime delegations or scoped credentials exists since
// D3-1a: those administration methods refuse every caller. The rows here are
// synthetic, written through the store writers by the test-only fixture and
// sponsored by an active human account, which the policy accepts as a sponsor.
// Generic agent tokens are historical too: `issueAgentToken` was removed
// (D3-1c), so the test-only writer issues them as the installation actor.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-access-policy-")); roots.push(root);
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  let now = Date.parse("2026-10-28T12:00:00.000Z");
  const clock = () => new Date(now).toISOString();
  const installation = { isCurrentInstallationActor: () => true };
  const identity = new IdentityService(store, clock, undefined, undefined, installation, store);
  const authority = syntheticRuntimeAuthority(store, clock);
  const add = (name: string, port: number) => store.addProject({ name, repositoryPath: `/code/${name}`, port, executable: "pnpm", args: ["run", "dev"] });
  const a = add("alpha", 3401);
  const b = add("beta", 3402);
  const agent = authority.agent();
  const delegate = (projectId: string, actions: RuntimeAction[], expectedRevision = 0, expiresAt?: string | null, principalId = agent.id, sponsorId?: string) =>
    authority.delegate({ principalId, projectId, actions, expectedRevision, ...(expiresAt !== undefined ? { expiresAt } : {}), ...(sponsorId ? { sponsorId } : {}) });
  const issue = (projects: Array<{ projectId: string; actions: RuntimeAction[] }>, expiresAt?: string, principalId = agent.id, requireDelegation = true) => {
    const issued = authority.issue({ principalId, label: "runtime", projects, ...(expiresAt ? { expiresAt } : {}) }, { requireDelegation });
    return { issued, actor: identity.authenticateBearer(issued.token) };
  };
  const allowed = (actor: AuthenticatedPrincipal, projectId: string, action: RuntimeAction) => {
    try { identity.authorizeRuntime(actor, projectId, action); return true; } catch { return false; }
  };
  const installationActor: AuthenticatedPrincipal = { principalId: "installation", principalKind: "installation", credentialId: "installation", authenticationMethod: "installation_token" };
  const agentTokens = legacyAgentTokens(store, identity, installationActor, clock);
  const generic = (principalId = agent.id) => identity.authenticateBearer(agentTokens.issue({ principalId, label: "generic" }).token);
  const database = (store as unknown as { database: { prepare(sql: string): { get(): unknown } } }).database;
  const audits = () => (database.prepare("SELECT count(*) AS n FROM controller_audit_events").get() as { n: number }).n;
  return { root, store, identity, authority, a, b, agent, delegate, issue, allowed, installationActor, agentTokens, generic, audits, advance: (ms: number) => { now += ms; }, clock };
}

const all: RuntimeAction[] = ["projects:read", "claims:manage", "runtime:control"];

describe("scoped runtime authorization", () => {
  it("intersects the exact credential ceiling with the per-project delegation and denies every other subject", () => {
    const f = fixture();
    f.delegate(f.a.id, all);
    const { actor } = f.issue([{ projectId: f.a.id, actions: ["projects:read", "claims:manage"] }]);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(true);
    expect(f.allowed(actor, f.a.id, "claims:manage")).toBe(true);
    // Delegated, but outside this credential's ceiling.
    expect(f.allowed(actor, f.a.id, "runtime:control")).toBe(false);
    // Cross-project and nonexistent projects are denied with one identical safe error.
    const errors = [f.b.id, "00000000-0000-4000-8000-00000000dead"].map((projectId) => {
      try { f.identity.authorizeRuntime(actor, projectId, "projects:read"); return null; } catch (error) { return error as IdentityError; }
    });
    expect(errors.map(error => [error?.code, error?.message])).toEqual([
      ["runtime_forbidden", errors[0]!.message], ["runtime_forbidden", errors[0]!.message],
    ]);
    // A generic agent token of the same principal keeps no runtime access.
    const generic = f.generic();
    expect(f.allowed(generic, f.a.id, "projects:read")).toBe(false);
    expect(f.identity.describeIdentity(generic).runtimeAccess).toEqual([]);
    // Another agent cannot borrow the delegation: its own ceiling on the same
    // project, which no delegation of its own covers, authorizes nothing.
    const other = f.authority.agent();
    const borrowed = f.issue([{ projectId: f.a.id, actions: ["projects:read"] }], undefined, other.id, false);
    expect(f.allowed(borrowed.actor, f.a.id, "projects:read")).toBe(false);
    expect(f.identity.runtimeAccessFor(borrowed.actor)).toEqual([]);
    // Installation authority gets nothing from this policy.
    expect(f.allowed(f.installationActor, f.a.id, "projects:read")).toBe(false);
    expect(f.identity.describeIdentity(actor).runtimeAccess).toEqual([{ projectId: f.a.id, actions: ["projects:read", "claims:manage"], expiresAt: null }]);
    f.store.close();
  });

  it("has no runtime delegation or credential administration, so no caller gains runtime authority and nothing is written", () => {
    const f = fixture();
    f.delegate(f.a.id, ["projects:read"]);
    const { actor, issued } = f.issue([{ projectId: f.a.id, actions: ["projects:read"] }]);
    const generic = f.generic();
    const before = {
      delegations: f.store.listRuntimeDelegations(f.agent.id),
      credentials: f.store.listPrincipalCredentials(f.agent.id),
      scopes: f.store.listRuntimeCredentialScopes(issued.credential.id),
      audits: f.audits(),
    };
    // Removed: the delegation actions (D3-1b, rows 11.18 to 11.20), the scoped
    // credential issue and rotation (D3-1c, rows 11.21 and 11.22) and the agent
    // token issue and revocation (D3-1c, rows 11.8 and 11.10). No service method
    // remains to reach the delegation or scoped credential writers.
    for (const removed of [
      "setRuntimeDelegation", "revokeRuntimeDelegation", "listRuntimeAccess",
      "issueRuntimeCredential", "rotateRuntimeCredential", "issueAgentToken", "revokeCredential",
    ]) expect(removed in f.identity, removed).toBe(false);
    // What remains only reads: no caller gains authority beyond the stored scope.
    for (const subject of [f.installationActor, actor, generic]) {
      for (const action of all) expect(f.allowed(subject, f.b.id, action)).toBe(false);
    }
    expect(f.allowed(f.installationActor, f.a.id, "projects:read")).toBe(false);
    expect(f.allowed(generic, f.a.id, "projects:read")).toBe(false);
    expect(f.identity.runtimeAccessFor(f.installationActor)).toEqual([]);
    expect(f.identity.runtimeAccessFor(generic)).toEqual([]);
    expect(f.identity.runtimeAccessFor(actor)).toEqual([{ projectId: f.a.id, actions: ["projects:read"], expiresAt: null }]);
    expect(f.store.listRuntimeDelegations(f.agent.id)).toEqual(before.delegations);
    expect(f.store.listPrincipalCredentials(f.agent.id)).toEqual(before.credentials);
    expect(f.store.listRuntimeCredentialScopes(issued.credential.id)).toEqual(before.scopes);
    expect(f.audits()).toBe(before.audits);
    // The stored scope keeps working: nothing changed it.
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(true);
    // A revoked caller is refused as unauthenticated and gains nothing.
    f.authority.revokeCredential(generic.credentialId);
    const afterRevocation = f.audits();
    expect(() => f.identity.runtimeAccessFor(generic)).toThrow(expect.objectContaining({ code: "invalid_credential" }));
    expect(() => f.identity.describeIdentity(generic)).toThrow(expect.objectContaining({ code: "invalid_credential" }));
    expect(f.allowed(generic, f.b.id, "projects:read")).toBe(false);
    expect(f.store.listRuntimeDelegations(f.agent.id)).toEqual(before.delegations);
    expect(f.audits()).toBe(afterRevocation);
    // A further historical generic token is still an unscoped agent token.
    expect(f.agentTokens.issue({ principalId: f.agent.id, label: "generic" }).credential.kind).toBe("agent_token");
    f.store.close();
  });

  it("accepts only an active human sponsor and never authorizes workers or unknown stored actions", () => {
    const f = fixture();
    f.delegate(f.a.id, all);
    const { actor } = f.issue([{ projectId: f.a.id, actions: all }]);
    expect(f.allowed(actor, f.a.id, "runtime:control")).toBe(true);
    // The stored sponsor is re-read at every decision; only an active human sponsors.
    const otherAgent = f.authority.agent();
    const worker = { id: "00000000-0000-4000-8000-0000000000aa", kind: "worker" as const, status: "active" as const };
    f.store.savePrincipal(worker, "test");
    const disabledHuman = f.authority.human();
    f.authority.disableAccount(disabledHuman.id);
    let revision = 1;
    for (const sponsorId of [otherAgent.id, worker.id, "installation", disabledHuman.id]) {
      f.delegate(f.a.id, all, revision++, undefined, f.agent.id, sponsorId);
      expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)?.sponsorId).toBe(sponsorId);
      expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
      expect(f.identity.runtimeAccessFor(actor)).toEqual([]);
    }
    const secondHuman = f.authority.human();
    f.delegate(f.a.id, all, revision++, undefined, f.agent.id, secondHuman.id);
    expect(f.allowed(actor, f.a.id, "runtime:control")).toBe(true);

    // A worker with a stored delegation and ceiling is an executor, never an operator.
    const workerToken = f.authority.credentialRecord(worker.id, "worker");
    f.store.saveRuntimeDelegation({ principalId: worker.id, projectId: f.b.id, sponsorId: f.authority.sponsor.id, actions: all, revision: 1,
      expiresAt: null, updatedAt: f.clock(), revokedAt: null }, 0, "test");
    f.store.issueScopedCredential({ ...workerToken.record, kind: "worker_token" }, [{ credentialId: workerToken.record.id, projectId: f.b.id, actions: all, createdAt: f.clock() }], "test");
    const workerActor = f.identity.authenticateBearer(workerToken.token);
    expect(workerActor.principalKind).toBe("worker");
    expect(f.allowed(workerActor, f.b.id, "projects:read")).toBe(false);
    expect(f.identity.runtimeAccessFor(workerActor)).toEqual([]);

    // Unknown stored actions are dropped on read, never widened into another permission.
    const unknown = ["projects:read", "env:read", "tests:launch", "logs:write"] as unknown as RuntimeAction[];
    expect(f.store.saveRuntimeDelegation({ principalId: f.agent.id, projectId: f.b.id, sponsorId: f.authority.sponsor.id, actions: unknown, revision: 1,
      expiresAt: null, updatedAt: f.clock(), revokedAt: null }, 0, "test")).toBe(true);
    expect(f.store.getRuntimeDelegation(f.agent.id, f.b.id)?.actions).toEqual(["projects:read"]);
    const loose = f.authority.credentialRecord(f.agent.id, "unknown");
    f.store.issueScopedCredential(loose.record, [{ credentialId: loose.record.id, projectId: f.b.id, actions: unknown, createdAt: f.clock() }], "test");
    expect(f.store.listRuntimeCredentialScopes(loose.record.id)).toEqual([{ credentialId: loose.record.id, projectId: f.b.id, actions: ["projects:read"], createdAt: f.clock() }]);
    const looseActor = f.identity.authenticateBearer(loose.token);
    expect(f.identity.runtimeAccessFor(looseActor)).toEqual([{ projectId: f.b.id, actions: ["projects:read"], expiresAt: null }]);
    for (const action of ["claims:manage", "runtime:control", "tests:run", "logs:read"] as const) expect(f.allowed(looseActor, f.b.id, action)).toBe(false);
    f.store.close();
  });

  it("enforces explicit delegation and credential expiry without defaults and reports the earlier one", () => {
    const f = fixture();
    const hour = 3_600_000;
    const delegationExpiry = new Date(Date.parse(f.clock()) + 2 * hour).toISOString();
    const credentialExpiry = new Date(Date.parse(f.clock()) + hour).toISOString();
    f.delegate(f.a.id, all, 0, delegationExpiry);
    f.delegate(f.b.id, all);
    expect(f.store.getRuntimeDelegation(f.agent.id, f.b.id)?.expiresAt).toBeNull();
    const unbounded = f.issue([{ projectId: f.b.id, actions: all }]);
    expect(unbounded.issued.credential.expiresAt).toBeNull();
    const { actor } = f.issue([{ projectId: f.a.id, actions: all }, { projectId: f.b.id, actions: ["projects:read"] }], credentialExpiry);
    expect(f.identity.describeIdentity(actor).runtimeAccess).toEqual([
      { projectId: f.a.id, actions: all, expiresAt: credentialExpiry },
      { projectId: f.b.id, actions: ["projects:read"], expiresAt: credentialExpiry },
    ].sort((x, y) => x.projectId.localeCompare(y.projectId)));
    expect(f.identity.runtimeAccessFor(unbounded.actor)).toEqual([{ projectId: f.b.id, actions: all, expiresAt: null }]);
    f.advance(hour);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    expect(f.allowed(unbounded.actor, f.b.id, "runtime:control")).toBe(true);
    const late = f.issue([{ projectId: f.a.id, actions: ["projects:read"] }]);
    expect(f.allowed(late.actor, f.a.id, "projects:read")).toBe(true);
    expect(f.identity.runtimeAccessFor(late.actor)).toEqual([{ projectId: f.a.id, actions: ["projects:read"], expiresAt: delegationExpiry }]);
    f.advance(hour);
    expect(f.allowed(late.actor, f.a.id, "projects:read")).toBe(false);
    // A ceiling written after the delegation expired authorizes nothing either.
    const afterExpiry = f.issue([{ projectId: f.a.id, actions: ["projects:read"] }], undefined, f.agent.id, false);
    expect(f.allowed(afterExpiry.actor, f.a.id, "projects:read")).toBe(false);
    expect(f.identity.runtimeAccessFor(afterExpiry.actor)).toEqual([]);
    f.store.close();
  });

  it("denies at an expired delegation bound across revisions until a revision clears it", () => {
    const f = fixture();
    const expiry = new Date(Date.parse(f.clock()) + 60_000).toISOString();
    f.delegate(f.a.id, all, 0, expiry);
    const { actor } = f.issue([{ projectId: f.a.id, actions: all }]);
    expect(f.delegate(f.a.id, ["projects:read"], 1).expiresAt).toBe(expiry);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(true);
    f.advance(60_000);
    expect(f.delegate(f.a.id, ["projects:read"], 2).expiresAt).toBe(expiry);
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toMatchObject({ revision: 3, expiresAt: expiry });
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    const cleared = f.delegate(f.a.id, ["projects:read"], 3, null);
    expect(cleared.expiresAt).toBeNull();
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toMatchObject({ revision: 4, expiresAt: null });
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(true);
    f.store.close();
  });

  it("applies CAS revocation tombstones, credential revocation, sponsor and agent disablement immediately", () => {
    const f = fixture();
    f.delegate(f.a.id, all);
    const { actor, issued } = f.issue([{ projectId: f.a.id, actions: all }]);
    // The store writer refuses a stale or skipped revision and writes nothing.
    const current = f.store.getRuntimeDelegation(f.agent.id, f.a.id)!;
    const audits = f.audits();
    expect(f.store.saveRuntimeDelegation({ ...current, revision: 1, updatedAt: f.clock(), revokedAt: f.clock() }, 0, "test")).toBe(false);
    expect(f.store.saveRuntimeDelegation({ ...current, actions: ["projects:read"], revision: 1 }, 0, "test")).toBe(false);
    expect(f.store.saveRuntimeDelegation({ ...current, actions: ["projects:read"], revision: 3 }, 1, "test")).toBe(false);
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toEqual(current);
    expect(f.audits()).toBe(audits);
    const tombstone = f.authority.revokeDelegation({ principalId: f.agent.id, projectId: f.a.id, expectedRevision: 1 });
    expect(tombstone).toMatchObject({ revision: 2, revokedAt: expect.any(String) });
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toEqual(tombstone);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    // The tombstone is kept; the credential's ceiling row stays and yields nothing.
    expect(f.store.listRuntimeDelegations(f.agent.id)).toMatchObject([{ projectId: f.a.id, revision: 2, revokedAt: expect.any(String) }]);
    expect(f.store.listRuntimeCredentialScopes(issued.credential.id)).toMatchObject([{ projectId: f.a.id, actions: all }]);
    expect(f.identity.runtimeAccessFor(actor)).toEqual([]);
    // Re-delegation is a new revision; the unchanged ceiling limits it again.
    f.delegate(f.a.id, ["projects:read"], 2);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(true);
    expect(f.allowed(actor, f.a.id, "runtime:control")).toBe(false);
    // Disabling the sponsor blocks the delegation without rewriting it; a new
    // revision under another active human sponsor restores it.
    const sponsored = f.store.getRuntimeDelegation(f.agent.id, f.a.id)!;
    f.authority.disableSponsor();
    expect(f.store.getPrincipal(f.authority.sponsor.id)?.status).toBe("revoked");
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toEqual(sponsored);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    f.delegate(f.a.id, ["projects:read"], 3, undefined, f.agent.id, f.authority.human().id);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(true);
    // Revoking one credential denies it alone.
    const second = f.issue([{ projectId: f.a.id, actions: ["projects:read"] }]);
    f.authority.revokeCredential(issued.credential.id);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    expect(() => f.identity.describeIdentity(actor)).toThrow(IdentityError);
    expect(f.allowed(second.actor, f.a.id, "projects:read")).toBe(true);
    // Disabling the agent account denies every credential it holds.
    f.authority.disableAccount(f.agent.id);
    expect(f.allowed(second.actor, f.a.id, "projects:read")).toBe(false);
    expect(() => f.identity.authenticateBearer(second.issued.token)).toThrow(IdentityError);
    f.store.close();
  });

  it("rotates atomically through the store writer, keeps or narrows the ceiling and never copies credential-bound grants", () => {
    const f = fixture();
    const expiry = new Date(Date.parse(f.clock()) + 3_600_000).toISOString();
    f.delegate(f.a.id, all);
    f.delegate(f.b.id, all);
    const { issued, actor } = f.issue([{ projectId: f.a.id, actions: all }, { projectId: f.b.id, actions: ["projects:read"] }], expiry);
    // The fixture keeps the retired rotation rules, so it cannot widen a ceiling or extend an expiry.
    expect(() => f.authority.rotate({ credentialId: issued.credential.id, projects: [{ projectId: f.b.id, actions: all }] })).toThrow(/narrow/);
    expect(() => f.authority.rotate({ credentialId: issued.credential.id, expiresAt: new Date(Date.parse(expiry) + 1000).toISOString() })).toThrow(/extend/);
    expect(f.allowed(actor, f.a.id, "runtime:control")).toBe(true);
    const rotated = f.authority.rotate({ credentialId: issued.credential.id, projects: [{ projectId: f.a.id, actions: ["projects:read", "claims:manage"] }] });
    expect(rotated).toMatchObject({ replacedCredentialId: issued.credential.id, credential: { expiresAt: expiry, label: "runtime" } });
    expect(f.store.getCredentialForAuthentication(issued.credential.id)).toMatchObject({ status: "revoked", revokedAt: expect.any(String) });
    expect(() => f.identity.authenticateBearer(issued.token)).toThrow(IdentityError);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    const next = f.identity.authenticateBearer(rotated.token);
    expect(f.identity.runtimeAccessFor(next)).toEqual([{ projectId: f.a.id, actions: ["projects:read", "claims:manage"], expiresAt: expiry }]);
    expect(f.allowed(next, f.b.id, "projects:read")).toBe(false);
    // Only the new credential's own ceiling rows exist. Vault grants bind the exact
    // (old) credential ID inside encrypted vault state and are therefore not carried over.
    expect(rotated.credential.id).not.toBe(issued.credential.id);
    expect(f.store.listRuntimeCredentialScopes(rotated.credential.id)).toHaveLength(1);
    // The writer's own guard: a replaced credential cannot be rotated twice, and nothing is written.
    const again = f.authority.credentialRecord(f.agent.id, "again", expiry);
    expect(f.store.rotateScopedCredential(issued.credential.id, f.clock(), again.record,
      [{ credentialId: again.record.id, projectId: f.a.id, actions: ["projects:read"], createdAt: f.clock() }], "test")).toBe(false);
    expect(f.store.getCredentialForAuthentication(again.record.id)).toBeNull();
    expect(f.store.listRuntimeCredentialScopes(again.record.id)).toEqual([]);
    expect(() => f.identity.authenticateBearer(again.token)).toThrow(IdentityError);
    f.store.close();
  });

  it("deletes delegations and ceilings with the registered project and never resurrects them", () => {
    const f = fixture();
    f.delegate(f.a.id, all);
    const { actor, issued } = f.issue([{ projectId: f.a.id, actions: all }]);
    f.store.removeProject(f.a.id, "test");
    expect(f.store.getRuntimeDelegation(f.agent.id, f.a.id)).toBeNull();
    expect(f.store.listRuntimeCredentialScopes(issued.credential.id)).toEqual([]);
    expect(f.allowed(actor, f.a.id, "projects:read")).toBe(false);
    const again = f.store.addProject({ name: "alpha", repositoryPath: "/code/alpha", port: 3401, executable: "pnpm", args: ["run", "dev"] });
    expect(again.id).not.toBe(f.a.id);
    expect(f.allowed(actor, again.id, "projects:read")).toBe(false);
    expect(f.identity.runtimeAccessFor(actor)).toEqual([]);
    f.store.close();
  });
});

import { establishFixtureSecurity } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { stripMigrationProvenance } from "./fixtures/legacy-registry";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { afterEach, describe, expect, it } from "vitest";

import { IdentityService, type CredentialAuthenticationRecord } from "@/server/modules/identity";
import { SqliteStateStore } from "./index";

const directories: string[] = [];
const NOW = "2026-09-13T12:00:00.000Z";
const AGENT_CREDENTIAL_ID = "00000000-0000-4000-8000-000000000001";
const AGENT_TOKEN = `wts_${AGENT_CREDENTIAL_ID}_${"a".repeat(64)}`;

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-identity-"));
  directories.push(directory);
  return join(directory, "state.sqlite3");
}

function agentCredential(): CredentialAuthenticationRecord {
  return {
    id: AGENT_CREDENTIAL_ID,
    principalId: "agent-1",
    kind: "agent_token",
    label: "Agent token",
    tokenPrefix: "wts_agent",
    verifierHash: createHash("sha256").update(AGENT_TOKEN).digest("hex"),
    status: "active",
    expiresAt: null,
    createdAt: NOW,
    revokedAt: null,
    lastUsedAt: null,
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("identity and knowledge access SQLite persistence", () => {
  it("applies the K1 migration to an existing controller database without replacing principals", () => {
    const path = databasePath();
    const initial = new SqliteStateStore(path);
    initial.saveRemotePrincipal({ id: "agent-before-k1", kind: "agent", status: "active" }, "bootstrap");
    initial.close();

    const legacy = unmanagedFixtureDatabase(path);
    stripMigrationProvenance(legacy);
    legacy.exec(`
      DROP TABLE knowledge_project_runtime_links;
      DROP TABLE knowledge_project_grants;
      DROP TABLE knowledge_projects;
      DROP TABLE principal_credentials;
      DELETE FROM schema_migrations WHERE version >= 17;
    `);
    legacy.close();

    establishFixtureSecurity(path);
    const migrated = openStoreAt49(path);
    expect(migrated.getPrincipal("agent-before-k1")).toEqual({
      id: "agent-before-k1", kind: "agent", status: "active",
    });
    migrated.saveKnowledgeProject({
      id: "knowledge-after-k1", name: "Migrated", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW,
    }, "bootstrap");
    expect(migrated.getKnowledgeProject("knowledge-after-k1")?.name).toBe("Migrated");
    migrated.close();
  });

  it("scrubs legacy display prefixes that contained token secret bytes", () => {
    const path = databasePath();
    const store = new SqliteStateStore(path);
    store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "bootstrap");
    store.saveCredential({ ...agentCredential(), tokenPrefix: `wts_${AGENT_CREDENTIAL_ID}_aaaaaaaa` }, "bootstrap");
    store.close();

    const legacy = unmanagedFixtureDatabase(path);
    stripMigrationProvenance(legacy);
    legacy.prepare("DELETE FROM schema_migrations WHERE version >= 18").run();
    legacy.close();

    establishFixtureSecurity(path);
    const migrated = openStoreAt49(path);
    expect(migrated.listPrincipalCredentials("agent-1")[0]?.tokenPrefix).toBe(`wts_${AGENT_CREDENTIAL_ID}`);
    migrated.close();
  });

  it("persists principals, credentials and project-scoped grants without returning verifiers", () => {
    const path = databasePath();
    const store = new SqliteStateStore(path);
    store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "installation");
    store.saveCredential(agentCredential(), "installation");
    store.saveKnowledgeProject({
      id: "knowledge-a", name: "Knowledge A", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW,
    }, "installation");
    store.saveKnowledgeProjectGrant({
      principalId: "agent-1", projectId: "knowledge-a", permissions: ["knowledge:write", "knowledge:read"], revokedAt: null,
    }, "installation");

    expect(store.getRemotePrincipal("agent-1")).toEqual(store.getPrincipal("agent-1"));
    expect(store.listPrincipals("agent")).toEqual([{ id: "agent-1", kind: "agent", status: "active" }]);
    expect(store.listPrincipalCredentials("agent-1")).toEqual([expect.not.objectContaining({ verifierHash: expect.anything() })]);
    expect(store.getKnowledgeProjectGrant("agent-1", "knowledge-a")?.permissions)
      .toEqual(["knowledge:read", "knowledge:write"]);
    expect(store.listKnowledgeProjectGrants("agent-1")).toEqual([{
      principalId: "agent-1",
      projectId: "knowledge-a",
      permissions: ["knowledge:read", "knowledge:write"],
      revokedAt: null,
    }]);
    store.close();

    const database = unmanagedFixtureDatabase(path, { readonly: true });
    const serialized = JSON.stringify(database.prepare("SELECT * FROM principal_credentials").all())
      + JSON.stringify(database.prepare("SELECT * FROM controller_audit_events").all());
    expect(serialized).not.toContain(AGENT_TOKEN);
    expect(serialized).not.toContain("a".repeat(64));
    database.close();
  });

  it("revokes an already authenticated credential without restarting", () => {
    const store = new SqliteStateStore(databasePath());
    store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "bootstrap");
    store.saveCredential(agentCredential(), "bootstrap");
    store.saveKnowledgeProject({
      id: "knowledge-a", name: "Knowledge A", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW,
    }, "installation");
    store.saveKnowledgeProjectGrant({
      principalId: "agent-1", projectId: "knowledge-a", permissions: ["knowledge:read"], revokedAt: null,
    }, "installation");
    const service = new IdentityService(store, () => NOW);
    const actor = service.authenticateBearer(AGENT_TOKEN);
    service.authorizeKnowledge(actor, "knowledge-a", "knowledge:read");

    expect(store.revokeCredential(AGENT_CREDENTIAL_ID, NOW, "installation")).toBe(true);
    expect(() => service.authorizeKnowledge(actor, "knowledge-a", "knowledge:read"))
      .toThrowError(expect.objectContaining({ code: "invalid_credential" }));
    store.close();
  });

  it("has no owner reader or writer and refuses to store an owner principal or owner session", () => {
    const path = databasePath();
    const store = new SqliteStateStore(path);
    for (const removed of ["getOwnerPrincipal", "ownerPrincipals", "createFirstOwnerPrincipal", "createFirstOwner"]) {
      expect(removed in store, removed).toBe(false);
    }
    expect(() => store.savePrincipal({ id: "owner-1", kind: "owner", status: "active" }, "installation"))
      .toThrow("Owner principals are historical");
    store.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "installation");
    // An owner session cannot be issued, even to an active agent; an agent token still can.
    expect(() => store.saveCredential({ ...agentCredential(), kind: "owner_session" }, "installation"))
      .toThrow("Owner sessions are historical");
    expect(store.listPrincipalCredentials("agent-1")).toEqual([]);
    store.saveCredential(agentCredential(), "installation");
    expect(store.listPrincipalCredentials("agent-1")).toEqual([expect.objectContaining({ id: AGENT_CREDENTIAL_ID, kind: "agent_token" })]);
    expect(store.getPrincipal("owner-1")).toBeNull();
    store.close();

    const database = unmanagedFixtureDatabase(path, { readonly: true });
    expect(database.prepare("SELECT COUNT(*) AS count FROM remote_principals WHERE kind = 'owner'").get()).toEqual({ count: 0 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM principal_credentials WHERE kind = 'owner_session'").get()).toEqual({ count: 0 });
    expect(database.prepare("SELECT COUNT(*) AS count FROM controller_audit_events WHERE event_type IN ('identity.owner_principal_created', 'identity.owner_bootstrapped')").get()).toEqual({ count: 0 });
    database.close();
  });

  it("keeps a knowledge project and records detachment when its runtime project is removed", () => {
    const store = new SqliteStateStore(databasePath());
    const runtime = store.addProject({
      name: "Runtime", repositoryPath: "/code/runtime", port: 3210, executable: "pnpm", args: ["run", "dev"],
    });
    store.saveKnowledgeProject({
      id: "knowledge-a", name: "Knowledge A", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW,
    }, "owner-1");
    const installation = { principalId: "installation", principalKind: "installation", credentialId: "installation", authenticationMethod: "installation_token" } as const;
    store.setKnowledgeProjectRuntimeLink({
      projectId: "knowledge-a", runtimeProjectId: runtime.id, linkedAt: NOW, unlinkedAt: null,
    }, 1, { actor: installation, projectId: "knowledge-a", idempotencyKey: "link", requestHash: "a".repeat(64) });

    store.removeProject(runtime.id, "owner-1");
    expect(store.getKnowledgeProject("knowledge-a")).toMatchObject({ id: "knowledge-a", revision: 2 });
    expect(store.getKnowledgeProjectRuntimeLink("knowledge-a")).toEqual({
      projectId: "knowledge-a", runtimeProjectId: null, linkedAt: NOW, unlinkedAt: expect.any(String),
    });
    store.close();
  });
});

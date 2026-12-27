import type {
  CredentialAuthenticationRecord,
  IdentityStore,
  KnowledgeProject,
  Principal,
  PrincipalCredential,
} from "@/server/modules/identity";
import { assertNotReservedOperator, assertNotReservedOperatorId, OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/server/modules/identity";
import Database from "better-sqlite3";

type CredentialRow = {
  id: string;
  principal_id: string;
  kind: CredentialAuthenticationRecord["kind"];
  label: string;
  token_prefix: string;
  verifier_hash: string;
  status: CredentialAuthenticationRecord["status"];
  expires_at: string | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};
type KnowledgeProjectRow = {
  id: string;
  name: string;
  status: KnowledgeProject["status"];
  revision: number;
  created_at: string;
  updated_at: string;
};

function mapCredential(row: CredentialRow): CredentialAuthenticationRecord {
  return {
    id: row.id,
    principalId: row.principal_id,
    kind: row.kind,
    label: row.label,
    tokenPrefix: row.token_prefix,
    verifierHash: row.verifier_hash,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
  };
}

function publicCredential(record: CredentialAuthenticationRecord): PrincipalCredential {
  return {
    id: record.id,
    principalId: record.principalId,
    kind: record.kind,
    label: record.label,
    tokenPrefix: record.tokenPrefix,
    status: record.status,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
    lastUsedAt: record.lastUsedAt,
  };
}

/**
 * Borrows the controller's singleton connection and never owns database lifecycle.
 *
 * Principals here are accounts. The reserved operator author (schema step 56)
 * is provenance only: the account readers never return it, so no credential
 * check, issuance or role path can resolve it, and every writer refuses it
 * before touching anything: as the principal it saves
 * ({@link assertNotReservedOperator}) or as the principal it binds
 * ({@link assertNotReservedOperatorId}), never by a credential's own ID. The
 * schema's guards refuse a direct write as well.
 *
 * Owner principals and owner sessions are historical (D3-1a): their rows stay
 * readable, but no writer here creates or changes an owner principal, issues
 * an owner session, or binds a credential to an owner principal.
 */
export class IdentityQueries implements IdentityStore {
  constructor(private readonly database: Database.Database) {}

  getPrincipal(id: string): Principal | null {
    return (this.database.prepare("SELECT id, kind, status FROM remote_principals WHERE id = ? AND id <> ? AND kind <> ?")
      .get(id, OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND) as Principal | undefined) ?? null;
  }

  listPrincipals(kind?: Principal["kind"]): Principal[] {
    const rows = kind
      ? this.database.prepare("SELECT id, kind, status FROM remote_principals WHERE kind = ? AND id <> ? AND kind <> ? ORDER BY id").all(kind, OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND)
      : this.database.prepare("SELECT id, kind, status FROM remote_principals WHERE id <> ? AND kind <> ? ORDER BY kind, id").all(OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND);
    return rows as Principal[];
  }

  savePrincipal(principal: Principal, actor: string): void {
    assertNotReservedOperator(principal);
    const existing = this.getPrincipal(principal.id);
    if (existing && existing.kind !== principal.kind) {
      throw new Error("Nie można zmienić rodzaju istniejącej tożsamości zdalnej.");
    }
    if (principal.kind === "human") throw new Error("Use protected human account operations.");
    if (principal.kind === "owner" || existing?.kind === "owner") throw new Error("Owner principals are historical and cannot be written.");
    this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO remote_principals(id, kind, status) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET status = excluded.status
      `).run(principal.id, principal.kind, principal.status);
      this.audit("identity.principal_saved", actor, { id: principal.id, kind: principal.kind, status: principal.status });
    })();
  }

  getCredentialForAuthentication(id: string): CredentialAuthenticationRecord | null {
    const row = this.database.prepare("SELECT * FROM principal_credentials WHERE id = ?").get(id) as CredentialRow | undefined;
    return row ? mapCredential(row) : null;
  }

  saveCredential(credential: CredentialAuthenticationRecord, actor: string): void {
    // The credential's principal, not its own ID: a credential may be called anything.
    assertNotReservedOperatorId(credential.principalId);
    const principalKind = this.getPrincipal(credential.principalId)?.kind;
    if (principalKind === "human") throw new Error("Human credentials are unavailable.");
    if (credential.kind === "owner_session" || principalKind === "owner") throw new Error("Owner sessions are historical and cannot be issued.");
    this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO principal_credentials(
          id, principal_id, kind, label, token_prefix, verifier_hash, status,
          expires_at, created_at, revoked_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        credential.id, credential.principalId, credential.kind, credential.label,
        credential.tokenPrefix, credential.verifierHash, credential.status,
        credential.expiresAt, credential.createdAt, credential.revokedAt, credential.lastUsedAt,
      );
      this.audit("identity.credential_issued", actor, {
        credentialId: credential.id,
        principalId: credential.principalId,
        kind: credential.kind,
        label: credential.label,
        tokenPrefix: credential.tokenPrefix,
        expiresAt: credential.expiresAt,
      });
    })();
  }

  listPrincipalCredentials(principalId: string): PrincipalCredential[] {
    return (this.database.prepare(`
      SELECT * FROM principal_credentials WHERE principal_id = ? ORDER BY created_at, id
    `).all(principalId) as CredentialRow[]).map(mapCredential).map(publicCredential);
  }

  revokeCredential(id: string, revokedAt: string, actor: string): boolean {
    return this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE principal_credentials SET status = 'revoked', revoked_at = ?
        WHERE id = ? AND status = 'active'
      `).run(revokedAt, id);
      if (result.changes > 0) this.audit("identity.credential_revoked", actor, { credentialId: id });
      return result.changes > 0;
    })();
  }

  getKnowledgeProject(id: string): KnowledgeProject | null {
    const row = this.database.prepare("SELECT * FROM knowledge_projects WHERE id = ?").get(id) as KnowledgeProjectRow | undefined;
    return row ? {
      id: row.id, name: row.name, status: row.status, revision: row.revision,
      createdAt: row.created_at, updatedAt: row.updated_at,
    } : null;
  }

  saveKnowledgeProject(project: KnowledgeProject, actor: string): void {
    this.database.transaction(() => {
      const existing = this.getKnowledgeProject(project.id);
      if (existing && project.revision !== existing.revision + 1) throw new Error("Nieaktualna rewizja projektu wiedzy.");
      if (!existing && project.revision !== 1) throw new Error("Nowy projekt wiedzy musi zaczynać od rewizji 1.");
      this.database.prepare(`
        INSERT INTO knowledge_projects(id, name, status, revision, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name, status = excluded.status,
          revision = excluded.revision, updated_at = excluded.updated_at
      `).run(project.id, project.name, project.status, project.revision, project.createdAt, project.updatedAt);
      this.audit("knowledge.project_saved", actor, { projectId: project.id, revision: project.revision, status: project.status });
    }).immediate();
  }

  private audit(eventType: string, actor: string, details: unknown): void {
    this.database.prepare(`
      INSERT INTO controller_audit_events(event_type, actor, details_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(eventType, actor, JSON.stringify(details), new Date().toISOString());
  }
}

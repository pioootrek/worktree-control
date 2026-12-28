import type Database from "better-sqlite3";
import type { CredentialAuthenticationRecord, PrincipalCredential } from "@/server/modules/identity";
import { IdentityQueries } from "../identity-queries";
import { assertNotReservedOperatorId } from "./reserved-operator-id";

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
 * Test-only reader and writer of stored machine credentials. The product
 * issues and revokes an account's token through the account administration and
 * verifies one through `MachineCredentialQueries`; tests need more: rows
 * of earlier releases, several tokens of one agent, and what a row holds after
 * an upgrade or a restore. A human or an owner gets no credential here either.
 */
export class CredentialQueries extends IdentityQueries {
  constructor(private readonly rows: Database.Database) { super(rows); }

  getCredentialForAuthentication(id: string): CredentialAuthenticationRecord | null {
    const row = this.rows.prepare("SELECT * FROM principal_credentials WHERE id = ?").get(id) as CredentialRow | undefined;
    return row ? mapCredential(row) : null;
  }

  saveCredential(credential: CredentialAuthenticationRecord, actor: string): void {
    // The credential's principal, not its own ID: a credential may be called anything.
    assertNotReservedOperatorId(credential.principalId);
    const principalKind = this.getPrincipal(credential.principalId)?.kind;
    if (principalKind === "human") throw new Error("Human credentials are unavailable.");
    if (credential.kind === "owner_session" || principalKind === "owner") throw new Error("Owner sessions are historical and cannot be issued.");
    this.rows.transaction(() => {
      this.rows.prepare(`
        INSERT INTO principal_credentials(
          id, principal_id, kind, label, token_prefix, verifier_hash, status,
          expires_at, created_at, revoked_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        credential.id, credential.principalId, credential.kind, credential.label,
        credential.tokenPrefix, credential.verifierHash, credential.status,
        credential.expiresAt, credential.createdAt, credential.revokedAt, credential.lastUsedAt,
      );
      this.record("identity.credential_issued", actor, {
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
    return (this.rows.prepare(`
      SELECT * FROM principal_credentials WHERE principal_id = ? ORDER BY created_at, id
    `).all(principalId) as CredentialRow[]).map(mapCredential).map(publicCredential);
  }

  revokeCredential(id: string, revokedAt: string, actor: string): boolean {
    return this.rows.transaction(() => {
      const result = this.rows.prepare(`
        UPDATE principal_credentials SET status = 'revoked', revoked_at = ?
        WHERE id = ? AND status = 'active'
      `).run(revokedAt, id);
      if (result.changes > 0) this.record("identity.credential_revoked", actor, { credentialId: id });
      return result.changes > 0;
    })();
  }

  private record(event: string, actor: string, details: unknown): void {
    this.rows.prepare("INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES (?, ?, ?, ?)")
      .run(event, actor, JSON.stringify(details), new Date().toISOString());
  }
}

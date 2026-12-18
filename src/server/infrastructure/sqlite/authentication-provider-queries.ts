import type Database from "better-sqlite3";
import { AuthenticationProviderError, type ProviderAuditEvent, type ProviderSubjectMapping, type ProviderSubjectStore } from "@/server/modules/authentication";
import { AuthenticationProtectionQueries } from "./authentication-protection-queries";

const REVISION = /^[0-9a-f]{32}$/;
const AUTHENTICATION_METHOD = /^[a-z][a-z0-9_]{0,63}$/;
type SubjectRow = { provider_id: string; subject: string; principal_id: string; status: "active" | "revoked"; linked_at: string; revoked_at: string | null };
const map = (row: SubjectRow): ProviderSubjectMapping => ({
  providerId: row.provider_id, subject: row.subject, principalId: row.principal_id,
  status: row.status, linkedAt: row.linked_at, revokedAt: row.revoked_at,
});

/**
 * Explicit provider-subject to account-principal mapping (migrations 38/42). Links
 * only by opaque subject ID; audit details hold IDs, never credentials or
 * contact data. Runs on the guarded core handle inside a provider borrow.
 */
export class AuthenticationProviderQueries implements ProviderSubjectStore {
  constructor(private readonly database: Database.Database, private readonly providerId: string) {}

  /**
   * Only an active human is a current provider account. A stored `owner`
   * (retired at schema 57, refused by its guards) is never one.
   */
  activeAccountKind(principalId: string): "human" | null {
    return this.database.prepare("SELECT 1 FROM remote_principals WHERE id=? AND kind='human' AND status='active'").get(principalId) ? "human" : null;
  }

  hasSubjectHistory(principalId: string): boolean {
    return Boolean(this.database.prepare("SELECT 1 FROM authentication_provider_subjects WHERE provider_id = ? AND principal_id = ? LIMIT 1").get(this.providerId, principalId));
  }

  link(input: { subject: string; principalId: string; actor: string }): ProviderSubjectMapping {
    return this.database.transaction(() => {
      const principal = this.database.prepare("SELECT kind, status FROM remote_principals WHERE id = ?").get(input.principalId) as { kind: string; status: string } | undefined;
      if (!principal || principal.kind !== "human" || principal.status !== "active") throw new AuthenticationProviderError("principal_unavailable", "Only an existing active account principal can be linked.");
      if (!this.database.prepare('SELECT 1 FROM "authentication_ba_user" WHERE "id" = ?').get(input.subject)) throw new AuthenticationProviderError("invalid_input", "The provider account does not exist.");
      const existing = this.find(input.subject);
      if (existing) {
        if (existing.status === "active" && existing.principalId === input.principalId) return existing;
        throw new AuthenticationProviderError("subject_conflict", "The provider account is already linked.");
      }
      if (this.findByPrincipal(input.principalId)) throw new AuthenticationProviderError("subject_conflict", "The principal already has a provider account.");
      if (this.hasSubjectHistory(input.principalId)) throw new AuthenticationProviderError("subject_conflict", "The principal has provider enrollment history.");
      const now = new Date().toISOString();
      this.database.prepare("INSERT INTO authentication_provider_subjects(provider_id, subject, principal_id, status, linked_at, revoked_at) VALUES (?, ?, ?, 'active', ?, NULL)")
        .run(this.providerId, input.subject, input.principalId, now);
      return this.find(input.subject)!;
    })();
  }

  find(subject: string): ProviderSubjectMapping | null {
    const row = this.database.prepare("SELECT * FROM authentication_provider_subjects WHERE provider_id = ? AND subject = ?").get(this.providerId, subject) as SubjectRow | undefined;
    return row ? map(row) : null;
  }

  findByPrincipal(principalId: string): ProviderSubjectMapping | null {
    const row = this.database.prepare("SELECT * FROM authentication_provider_subjects WHERE provider_id = ? AND principal_id = ? AND status = 'active' AND revoked_at IS NULL").get(this.providerId, principalId) as SubjectRow | undefined;
    return row ? map(row) : null;
  }

  hasLocalEnrollment(principalId: string): boolean {
    const mapping = this.findByPrincipal(principalId);
    if (!mapping || !this.database.prepare(`SELECT 1 FROM authentication_ba_user u
      JOIN authentication_ba_account a ON a."userId"=u.id AND a."providerId"='credential'
      WHERE u.id=? AND typeof(a.password)='text' AND length(a.password)>0 LIMIT 1`).get(mapping.subject)) return false;
    const protection = new AuthenticationProtectionQueries(this.database, this.providerId);
    const policy = protection.account(mapping.subject);
    // A newly provisioned password account establishes its policy on first login.
    if (!policy) return true;
    const native = protection.native(mapping.subject);
    return policy.totpSelected === (native.twoFactorEnabled && native.totp?.verified === true)
      && policy.passkeySelected === (native.trusted > 0);
  }

  resolveActivePrincipal(subject: string): string | null {
    const row = this.database.prepare(`SELECT s.principal_id FROM authentication_provider_subjects s
      JOIN remote_principals p ON p.id = s.principal_id
      WHERE s.provider_id = ? AND s.subject = ? AND s.status = 'active' AND s.revoked_at IS NULL AND p.kind = 'human' AND p.status = 'active'`)
      .get(this.providerId, subject) as { principal_id: string } | undefined;
    return row?.principal_id ?? null;
  }

  revoke(input: { subject: string; actor: string }): ProviderSubjectMapping {
    return this.database.transaction(() => {
      const current = this.find(input.subject);
      if (!current || current.status !== "active") throw new AuthenticationProviderError("not_linked", "The provider account is not linked.");
      this.database.prepare("UPDATE authentication_provider_subjects SET status = 'revoked', revoked_at = ? WHERE provider_id = ? AND subject = ? AND status = 'active'")
        .run(new Date().toISOString(), this.providerId, input.subject);
      this.record("authentication.provider.subject_revoked", { subject: input.subject, principalId: current.principalId, actor: input.actor });
      return this.find(input.subject)!;
    })();
  }

  /**
   * A hooked administration change adds its random revision and the author's
   * trusted authentication method. Both are validated labels, never secrets.
   */
  record(event: ProviderAuditEvent, input: { subject: string; principalId: string; actor: string; revision?: string; authenticationMethod?: string }): void {
    const administration = input.revision !== undefined || input.authenticationMethod !== undefined;
    if (administration && (typeof input.revision !== "string" || !REVISION.test(input.revision)
      || typeof input.authenticationMethod !== "string" || !AUTHENTICATION_METHOD.test(input.authenticationMethod))) {
      throw new AuthenticationProviderError("invalid_input", "The audit record is invalid.");
    }
    const details = { providerId: this.providerId, subject: input.subject, principalId: input.principalId,
      ...(administration ? { revision: input.revision, authenticationMethod: input.authenticationMethod } : {}) };
    this.database.prepare("INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES (?, ?, ?, ?)")
      .run(event, input.actor, JSON.stringify(details), new Date().toISOString());
  }

  /** The guarded handle reports the shared connection's real state. */
  inTransaction(): boolean { return this.database.inTransaction; }

  /** The pinned adapter stores the trimmed, lowercased address; both forms are compared. */
  emailInUse(email: string): boolean {
    return Boolean(this.database.prepare('SELECT 1 FROM "authentication_ba_user" WHERE "email" = ? OR lower("email") = ? LIMIT 1').get(email, email));
  }

  hasNativeSessions(subject: string): boolean {
    return Boolean(this.database.prepare('SELECT 1 FROM "authentication_ba_session" WHERE "userId" = ? LIMIT 1').get(subject));
  }
}

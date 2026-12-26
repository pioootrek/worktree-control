import type Database from "better-sqlite3";

import type { AuthenticationPolicy, AuthenticationStore } from "@/server/modules/authentication";

const MODES = new Set(["legacy", "open", "token", "better-auth"]);
/**
 * The schema step of `coordination_sessions` (`COORDINATION_SESSION_VERSION`).
 * A literal, so this module imports no coordination code; a test compares them.
 */
export const AUTHENTICATION_COORDINATION_STEP = 59;

function parsePolicy(value: string): AuthenticationPolicy {
  const parsed = JSON.parse(value) as Partial<AuthenticationPolicy>;
  const token = parsed.token;
  const validToken = token === null || (
    typeof token === "object" && token !== undefined
    && typeof token.id === "string" && typeof token.prefix === "string"
    && typeof token.verifierHash === "string" && typeof token.createdAt === "string"
  );
  if (!MODES.has(parsed.mode as string) || !validToken || !Number.isInteger(parsed.generation) || parsed.generation! < 0) {
    throw new Error("Zapisana polityka uwierzytelniania jest nieprawidłowa.");
  }
  return parsed as AuthenticationPolicy;
}

export class AuthenticationQueries implements AuthenticationStore {
  constructor(private readonly database: Database.Database) {}

  /** Fails closed: a missing or corrupted policy never degrades to a weaker mode. */
  getAuthenticationPolicy(): AuthenticationPolicy {
    const row = this.database.prepare("SELECT value_json FROM controller_settings WHERE key = 'authentication'")
      .get() as { value_json: string } | undefined;
    if (!row) throw new Error("Brak zapisanej polityki uwierzytelniania.");
    return parsePolicy(row.value_json);
  }

  saveAuthenticationPolicy(policy: AuthenticationPolicy, event: string, actor: string): void {
    this.database.transaction(() => {
      const now = new Date().toISOString();
      const previous = this.database.prepare(`SELECT CASE WHEN json_valid(value_json) THEN json_extract(value_json, '$.generation') END
        FROM controller_settings WHERE key = 'authentication'`).pluck().get();
      this.database.prepare(`
        INSERT INTO controller_settings(key, value_json, updated_at)
        VALUES ('authentication', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(JSON.stringify(policy), now);
      // A generation change durably invalidates every coordination session bound to another
      // generation, in this transaction. A save that keeps the generation (a pending mode
      // selection) deletes nothing: every stored session carries the current generation.
      if (this.database.prepare("SELECT 1 FROM schema_migrations WHERE version >= ? LIMIT 1").get(AUTHENTICATION_COORDINATION_STEP)) {
        this.database.prepare("DELETE FROM coordination_sessions WHERE policy_generation <> ?").run(policy.generation);
      }
      if (previous !== policy.generation) this.cancelInstallationRequests(now);
      this.database.prepare(`
        INSERT INTO controller_audit_events(event_type, actor, details_json, created_at)
        VALUES (?, ?, ?, ?)
      `).run(event, actor, JSON.stringify({
        mode: policy.mode,
        tokenPrefix: policy.token?.prefix ?? null,
        generation: policy.generation,
      }), now);
    }).immediate();
  }

  /**
   * A rotated or retired installation token takes its unstarted remote work
   * with it: a request nobody was assigned is cancelled, and one whose
   * assignment the worker has not confirmed gets a cancellation to deliver.
   * Work that began may finish. An account's requests are decided on its
   * current grants when they are assigned, and the local operator uses no token.
   */
  private cancelInstallationRequests(now: string): void {
    this.database.prepare(`INSERT OR IGNORE INTO remote_verification_cancellations(request_id, requested_at)
      SELECT r.id, ? FROM remote_verification_requests r WHERE r.requested_by = 'installation' AND (r.phase = 'pending'
        OR (r.phase = 'assigned' AND EXISTS (SELECT 1 FROM remote_verification_attempts a WHERE a.request_id = r.id AND a.phase = 'assigned')))`).run(now);
    this.database.prepare("UPDATE remote_verification_requests SET phase = 'cancelled', updated_at = ? WHERE requested_by = 'installation' AND phase = 'pending'").run(now);
  }
}

import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { OWNER_CONTINUITY_VERSION } from "./owner-continuity-migration";

/**
 * The storage side of the operations account administration (D3-1a:
 * `account.list`, `account.get`, `account.create`, `account.disable`), exposed
 * by the store as a structural port on its owned core connection. It opens no
 * connection, runs no authorization and imports no operations code: it
 * answers stored facts, unvalidated beyond their presence, and performs the
 * two writes. The operation (`modules/operations/accounts.ts`) validates
 * every answer and decides every refusal before its commit point. Call within
 * an admitted core phase.
 *
 * It requires schema 57: from there no principal of kind `owner` can be
 * written (the step's guards), so the reads return such a row as stored and
 * the operation refuses it, never treating it as an account.
 *
 * Reads are several statements inside one admitted phase on the sole owned
 * connection, so no other writer can run between them. Every read is bounded
 * by the limit its caller passes; the grants read refuses past its bound
 * instead of truncating.
 */
export const ACCOUNT_ADMINISTRATION_VERSION = OWNER_CONTINUITY_VERSION;
/**
 * The most grant rows one account read returns, as `ACCOUNT_GRANTS_READ_LIMIT`:
 * five project roles on each of 1000 projects plus the installation role.
 * More is refused, never truncated.
 */
export const ACCOUNT_ADMINISTRATION_GRANTS_LIMIT = 5 * 1000 + 1;

/** One stored principal, as stored. */
export interface StoredAccountRow { readonly id: unknown; readonly kind: unknown; readonly status: unknown }
/** One stored agent token, as stored, without its verifier, prefix or usage time. */
export interface StoredTokenRow {
  readonly id: unknown; readonly label: unknown; readonly status: unknown;
  readonly createdAt: unknown; readonly expiresAt: unknown; readonly revokedAt: unknown;
}
/** One stored grant row, as stored. */
export interface StoredAccountGrantRow { readonly role: unknown; readonly scopeKind: unknown; readonly projectId: unknown }
/** An account with what its summary releases: enrollment state and up to `tokens` + 1 tokens. */
export interface StoredAccountSummary extends StoredAccountRow { readonly enrollment: unknown; readonly tokens: readonly StoredTokenRow[] }
/** Preconditions of a disable, read together. */
export interface StoredDisableFacts {
  readonly kind: unknown;
  readonly status: unknown;
  /** The account holds the stored installation `admin` grant. */
  readonly admin: unknown;
  /** Another active human account holds it. */
  readonly otherActiveAdmin: unknown;
}
/** Who a write is attributed to: the trusted author of the admitted phase. */
export interface AccountAuditAuthor { readonly principalId: string; readonly authenticationMethod: string }
export interface AccountDisableChange {
  /** Refuse the last active human holding `admin` (everyone but the trusted live operator). */
  readonly protectLastAdmin: boolean;
  /** Canonical ISO instant of the revocations and the audit row. */
  readonly at: string;
  /** Most provider sessions this call removes. */
  readonly sessionLimit: number;
  readonly author: AccountAuditAuthor;
}
export interface AccountDisableOutcome {
  readonly kind: "human" | "agent";
  readonly changed: boolean;
  readonly revokedTokens: number;
  readonly reclaimedSessions: number;
  readonly sessionsRemaining: boolean;
}

/** Thrown by a write whose preconditions no longer hold inside its transaction; nothing was written. */
export class AccountAdministrationConflict extends Error {
  constructor(readonly code: "account_exists" | "account_not_found" | "not_an_account" | "last_admin") {
    super(`Account administration refused: ${code}.`);
    this.name = "AccountAdministrationConflict";
  }
}

const text = (value: unknown): string => {
  if (typeof value !== "string") throw new TypeError("Expected text.");
  return value;
};
const count = (value: unknown, maximum: number): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) throw new TypeError("Expected a bounded count.");
  return value as number;
};

/**
 * Account kinds the reads return. `owner` is returned as stored so that the
 * operation refuses it; `worker`, `installation` and the reserved operator
 * author are not accounts and are never returned by a listing.
 */
const LISTED_KINDS = "('human','agent','owner')";
const ENROLLMENT = `CASE
  WHEN EXISTS(SELECT 1 FROM authentication_provider_subjects m WHERE m.provider_id='better-auth' AND m.principal_id=p.id AND m.status='active' AND m.revoked_at IS NULL) THEN 'active'
  WHEN EXISTS(SELECT 1 FROM authentication_provider_subjects m WHERE m.provider_id='better-auth' AND m.principal_id=p.id) THEN 'revoked'
  ELSE 'absent' END`;
const ADMIN = "g.role='admin' AND g.scope_kind='installation' AND g.project_id IS NULL";
const SESSIONS = `SELECT s."id" FROM "authentication_ba_session" s JOIN authentication_provider_subjects m ON m.subject=s."userId"
  WHERE m.provider_id='better-auth' AND m.principal_id=?`;

export class AccountAdministrationQueries {
  constructor(private readonly database: Database.Database) {
    schemaTarget(ACCOUNT_ADMINISTRATION_VERSION);
  }

  /** The stored `{ kind, status }` of a principal, or null. Used to verify a write's author. */
  principal(id: string): { kind: unknown; status: unknown } | null {
    const row = this.database.prepare("SELECT kind,status FROM remote_principals WHERE id=?").get(text(id)) as { kind: unknown; status: unknown } | undefined;
    return row ? { kind: row.kind, status: row.status } : null;
  }

  /**
   * Up to `limit + 1` accounts (and stored `owner` rows) after `after` in ID
   * order, each with up to `tokens + 1` agent tokens: the caller detects the
   * next page and truncation from the extra row.
   */
  page(after: string | null, limit: number, tokens: number): StoredAccountSummary[] {
    const rows = this.database.prepare(`SELECT p.id AS id,p.kind AS kind,p.status AS status,${ENROLLMENT} AS enrollment
      FROM remote_principals p WHERE p.kind IN ${LISTED_KINDS} AND p.id>? ORDER BY p.id LIMIT ?`)
      .all(after === null ? "" : text(after), count(limit, 1000) + 1) as Array<StoredAccountRow & { enrollment: unknown }>;
    return rows.map(row => ({ ...row, tokens: this.tokens(text(row.id), tokens) }));
  }

  /** One account (or stored `owner` row) with its summary facts, or null for any other or no principal. */
  account(id: string, tokens: number): StoredAccountSummary | null {
    const row = this.database.prepare(`SELECT p.id AS id,p.kind AS kind,p.status AS status,${ENROLLMENT} AS enrollment
      FROM remote_principals p WHERE p.id=? AND p.kind IN ${LISTED_KINDS}`).get(text(id)) as (StoredAccountRow & { enrollment: unknown }) | undefined;
    return row ? { ...row, tokens: this.tokens(text(row.id), tokens) } : null;
  }

  /**
   * Every stored grant of the account in insertion order, whatever its kind
   * and status (management reads the stored grants; decisions filter them).
   * Throws above {@link ACCOUNT_ADMINISTRATION_GRANTS_LIMIT}.
   */
  grants(id: string): StoredAccountGrantRow[] {
    const rows = this.database.prepare("SELECT role,scope_kind AS scopeKind,project_id AS projectId FROM account_grants WHERE account_id=? ORDER BY rowid LIMIT ?")
      .all(text(id), ACCOUNT_ADMINISTRATION_GRANTS_LIMIT + 1) as StoredAccountGrantRow[];
    if (rows.length > ACCOUNT_ADMINISTRATION_GRANTS_LIMIT) throw new Error("Account grants exceed their read limit.");
    return rows;
  }

  /** The preconditions of a disable, or null when no principal has the ID. */
  disableFacts(id: string): StoredDisableFacts | null {
    return (this.database.prepare(`SELECT p.kind AS kind,p.status AS status,
        EXISTS(SELECT 1 FROM account_grants g WHERE g.account_id=p.id AND ${ADMIN}) AS admin,
        EXISTS(SELECT 1 FROM account_grants g JOIN remote_principals q ON q.id=g.account_id
          WHERE ${ADMIN} AND q.kind='human' AND q.status='active' AND q.id<>p.id) AS otherActiveAdmin
      FROM remote_principals p WHERE p.id=?`).get(text(id)) as StoredDisableFacts | undefined) ?? null;
  }

  /**
   * Inserts the account and its audit row in one immediate transaction. It
   * writes no credential, grant, provider mapping or enrollment. Throws when
   * the ID exists; nothing is written then.
   */
  create(id: string, kind: "human" | "agent", at: string, author: AccountAuditAuthor): void {
    if (kind !== "human" && kind !== "agent") throw new TypeError("Unknown account kind.");
    this.database.transaction(() => {
      if (this.principal(id)) throw new AccountAdministrationConflict("account_exists");
      this.database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,'active')").run(text(id), kind);
      this.audit("account.created", author, at, { accountId: id, kind });
    }).immediate();
  }

  /**
   * Disables an account in one immediate transaction: it re-reads the
   * preconditions (the account exists and is a human or agent; with
   * `protectLastAdmin`, an active human holding `admin` is not the last one),
   * sets the status, revokes every active credential, removes up to
   * `sessionLimit` provider sessions of every subject ever mapped to it
   * (revoked mappings included; the native cascades remove their evidence
   * and issuance rows) and writes one audit row when anything changed. The
   * mapping, the stored grants, revoked credentials and history are kept.
   * Repeating it on a disabled account finishes the cleanup and changes
   * nothing else. A refused precondition throws and writes nothing.
   */
  disable(id: string, change: AccountDisableChange): AccountDisableOutcome {
    const limit = count(change.sessionLimit, 1_000_000), at = text(change.at);
    return this.database.transaction((): AccountDisableOutcome => {
      const facts = this.disableFacts(id);
      if (!facts) throw new AccountAdministrationConflict("account_not_found");
      const kind = facts.kind;
      if (kind !== "human" && kind !== "agent") throw new AccountAdministrationConflict("not_an_account");
      if (change.protectLastAdmin && kind === "human" && facts.status === "active" && facts.admin === 1 && facts.otherActiveAdmin !== 1) {
        throw new AccountAdministrationConflict("last_admin");
      }
      const changed = this.database.prepare("UPDATE remote_principals SET status='revoked' WHERE id=? AND status='active' AND kind IN ('human','agent')").run(text(id)).changes === 1;
      const revokedTokens = this.database.prepare("UPDATE principal_credentials SET status='revoked',revoked_at=? WHERE principal_id=? AND status='active'").run(at, id).changes;
      const stored = (this.database.prepare(`SELECT count(*) AS n FROM (${SESSIONS} LIMIT ?)`).get(id, limit + 1) as { n: number }).n;
      const reclaimedSessions = stored === 0 ? 0
        : this.database.prepare(`DELETE FROM "authentication_ba_session" WHERE "id" IN (${SESSIONS} LIMIT ?)`).run(id, limit).changes;
      const outcome: AccountDisableOutcome = { kind, changed, revokedTokens, reclaimedSessions, sessionsRemaining: stored > limit };
      if (changed || revokedTokens > 0 || reclaimedSessions > 0) {
        this.audit("account.disabled", change.author, at, { accountId: id, kind, changed, revokedTokens, reclaimedSessions });
      }
      return outcome;
    }).immediate();
  }

  /** Up to `limit + 1` agent tokens of one principal: active first, then newest. */
  private tokens(principalId: string, limit: number): StoredTokenRow[] {
    return this.database.prepare(`SELECT id,label,status,created_at AS createdAt,expires_at AS expiresAt,revoked_at AS revokedAt
      FROM principal_credentials WHERE principal_id=? AND kind='agent_token' ORDER BY status='active' DESC,created_at DESC,id DESC LIMIT ?`)
      .all(principalId, count(limit, 100) + 1) as StoredTokenRow[];
  }

  private audit(eventType: string, author: AccountAuditAuthor, at: string, details: Record<string, unknown>): void {
    this.database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,?,?,?)")
      .run(eventType, text(author.principalId), JSON.stringify({ ...details, authenticationMethod: text(author.authenticationMethod) }), at);
  }
}

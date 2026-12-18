import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { ROLE_REVISION_ABSENT, ROLE_REVISION_PATTERN, ROLE_REVISION_VERSION, type RoleRevisionScope } from "./role-revision-migration";

/**
 * The storage side of role administration (D3-1b: `role.grant`,
 * `role.revoke`, `role.list`, `admin_role.grant`, `admin_role.revoke`),
 * exposed by the store as a structural port on its owned core connection.
 * It opens no connection, runs no authorization and imports no operations
 * code: it answers stored facts, unvalidated beyond their presence, and
 * performs the one write. The operation validates every answer and decides
 * every refusal before its commit point; the write re-checks each of them in
 * its own transaction and throws {@link RoleAdministrationConflict} instead of
 * writing. Call within an admitted core phase.
 *
 * Revisions are the step-58 `role_revisions` rows, kept by the step's
 * triggers on every insert and deletion of a grant: one per project (the
 * project's roles) and one per account for the installation scope (that
 * account's `admin` grant). A revision is opaque; a scope without a row reads
 * as `"0"`. This module never writes a revision itself: the grant row it
 * inserts or deletes moves it, in the same transaction.
 */
export const ROLE_ADMINISTRATION_VERSION = ROLE_REVISION_VERSION;
/**
 * Most grants one account may hold: the account read bounds
 * (`ACCOUNT_GRANTS_READ_LIMIT`, `ACCOUNT_ADMINISTRATION_GRANTS_LIMIT`, five
 * project roles on each of 1000 projects plus `admin`), so every account
 * stays readable; a grant past it is refused. A literal, because this port
 * imports no other step module; a test compares them.
 */
export const ROLE_ADMINISTRATION_GRANT_CAP = 5 * 1000 + 1;
/** Most accounts one page read returns, its lookahead included. */
export const ROLE_ADMINISTRATION_PAGE_LIMIT = 1000 + 1;

type Scope = RoleRevisionScope;
/** Who a write is attributed to: the trusted author of the admitted phase. */
export interface RoleAuditAuthor { readonly principalId: string; readonly authenticationMethod: string }
/** The stored facts of one role change, read together. */
export interface StoredRoleFacts {
  /** Raw `remote_principals.kind`, null without a principal. */
  readonly kind: string | null;
  /** Raw `remote_principals.status`, null without a principal. */
  readonly status: string | null;
  /** Raw `knowledge_projects.status`; null for the installation scope or a missing project. */
  readonly projectStatus: string | null;
  /** The scope's revision: the project's, or the account's installation revision for `admin`. */
  readonly revision: string;
  /** The account holds this role in this scope. */
  readonly held: boolean;
  /** Another active human account holds the installation `admin` grant. */
  readonly otherActiveAdmin: boolean;
  /** Every stored grant of the account, any scope, counted up to the cap plus one. */
  readonly grantCount: number;
}
/** One grantee of a project, as stored. */
export interface StoredProjectGrantee {
  readonly accountId: string;
  readonly kind: string;
  /** Raw stored status: `active` or `revoked` (disabled). */
  readonly status: string;
  /** Its roles on the project, in contract order. */
  readonly roles: string[];
}
export interface StoredProjectRolePage { readonly revision: string; readonly items: StoredProjectGrantee[] }
export interface RoleChange {
  readonly accountId: string;
  /** The project of a project role; null only for `admin`. */
  readonly projectId: string | null;
  readonly role: string;
  /** Grant (true) or revoke (false). */
  readonly grant: boolean;
  /** The scope revision the caller read; checked even when the change is redundant. */
  readonly expectedRevision: string;
  /** Refuse revoking `admin` from the last active human holding it (everyone but the trusted live operator). */
  readonly protectLastAdmin: boolean;
  /** Canonical ISO instant of the grant and the audit row. */
  readonly at: string;
  readonly author: RoleAuditAuthor;
}
export interface RoleChangeOutcome { readonly changed: boolean; readonly revision: string }

/** Thrown by a write whose preconditions no longer hold inside its transaction; nothing was written. */
export class RoleAdministrationConflict extends Error {
  constructor(readonly code:
    | "revision_conflict" | "account_not_found" | "not_an_account" | "project_not_found"
    | "recipient_kind" | "account_inactive" | "project_inactive" | "grant_limit" | "last_admin") {
    super(`Role administration refused: ${code}.`);
    this.name = "RoleAdministrationConflict";
  }
}

const text = (value: unknown): string => {
  if (typeof value !== "string") throw new TypeError("Expected text.");
  return value;
};
const optionalText = (value: unknown): string | null => value === null ? null : text(value);
const count = (value: unknown, maximum: number): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum) throw new TypeError("Expected a bounded count.");
  return value as number;
};
/**
 * The contract's six roles in its order (`roleDefinitions` in
 * `src/shared/contracts/operations.ts`), each with its scope and the account
 * kind that may receive it (`any` for both). A literal, so production code
 * imports neither the contract nor another step module; a test compares it
 * with the contract and with the step-52 table's literal.
 */
export const ROLE_ADMINISTRATION_ROLES = Object.freeze([
  ["reader", "project", "any"], ["operator", "project", "any"], ["maintainer", "project", "human"],
  ["secrets", "project", "any"], ["executor", "project", "agent"], ["admin", "installation", "human"],
] as const);
type Role = typeof ROLE_ADMINISTRATION_ROLES[number][0];
const SCOPES: ReadonlyMap<string, Scope> = new Map(ROLE_ADMINISTRATION_ROLES.map(([role, scope]): [string, Scope] => [role, scope]));
const RECIPIENTS: ReadonlyMap<string, "any" | "human" | "agent"> = new Map(ROLE_ADMINISTRATION_ROLES.map(([role, , recipient]): [string, "any" | "human" | "agent"] => [role, recipient]));
/** Grant rows one account can hold on one project: one per project role (the unique key). */
const PROJECT_ROLES = ROLE_ADMINISTRATION_ROLES.filter(([, scope]) => scope === "project").length;
/** Contract role order, from the literal above: static SQL text, no input in it. */
const ROLE_ORDER = `CASE g.role ${ROLE_ADMINISTRATION_ROLES.map(([role], index) => `WHEN '${role}' THEN ${index}`).join(" ")} ELSE ${ROLE_ADMINISTRATION_ROLES.length} END`;
const ADMIN = "g.role='admin' AND g.scope_kind='installation' AND g.project_id IS NULL";

/** The request's role and its scope; throws when they disagree (the operation never asks so). */
function scopeOf(role: string, projectId: string | null): Scope {
  const scope = SCOPES.get(text(role));
  if (!scope) throw new TypeError("Unknown role.");
  if ((scope === "installation") !== (optionalText(projectId) === null)) throw new TypeError("Role and scope disagree.");
  return scope;
}

/** The revision of one scope: `project` with the project ID, `installation` with the account ID; `"0"` without a row. */
function readRoleRevision(database: Database.Database, scope: Scope, subjectId: string): string {
  if (scope !== "project" && scope !== "installation") throw new TypeError("Unknown role scope.");
  const row = database.prepare("SELECT revision FROM role_revisions WHERE scope_kind=? AND subject_id=?").get(scope, text(subjectId)) as { revision: unknown } | undefined;
  if (!row) return ROLE_REVISION_ABSENT;
  if (typeof row.revision !== "string" || !ROLE_REVISION_PATTERN.test(row.revision)) throw new Error("Malformed stored role revision.");
  return row.revision;
}

export class RoleAdministrationQueries {
  constructor(private readonly database: Database.Database) {
    schemaTarget(ROLE_ADMINISTRATION_VERSION);
  }

  /**
   * The account's installation role revision (its `admin` grant): what
   * `account.get` reports and `admin_role.grant` and `admin_role.revoke`
   * expect; `"0"` while it has never changed. Answers for any ID.
   */
  adminRevision(accountId: string): string {
    return readRoleRevision(this.database, "installation", text(accountId));
  }

  /** The stored facts of granting or revoking `role` for `accountId` in its scope. */
  facts(accountId: string, projectId: string | null, role: string): StoredRoleFacts {
    const scope = scopeOf(role, projectId);
    const account = this.database.prepare("SELECT kind,status FROM remote_principals WHERE id=?").get(text(accountId)) as { kind: string; status: string } | undefined;
    const project = projectId === null ? undefined
      : this.database.prepare("SELECT status FROM knowledge_projects WHERE id=?").get(projectId) as { status: string } | undefined;
    const held = this.database.prepare("SELECT 1 FROM account_grants WHERE account_id=? AND role=? AND scope_kind=? AND project_id IS ?")
      .get(accountId, role, scope, projectId) !== undefined;
    const otherActiveAdmin = this.database.prepare(`SELECT 1 FROM account_grants g JOIN remote_principals q ON q.id=g.account_id
      WHERE ${ADMIN} AND q.kind='human' AND q.status='active' AND q.id<>? LIMIT 1`).get(accountId) !== undefined;
    const { n } = this.database.prepare("SELECT count(*) AS n FROM (SELECT 1 FROM account_grants WHERE account_id=? LIMIT ?)")
      .get(accountId, ROLE_ADMINISTRATION_GRANT_CAP + 1) as { n: number };
    return {
      kind: account ? account.kind : null,
      status: account ? account.status : null,
      projectStatus: project ? project.status : null,
      revision: readRoleRevision(this.database, scope, scope === "project" ? projectId as string : accountId),
      held, otherActiveAdmin, grantCount: n,
    };
  }

  /**
   * Up to `limit` human and agent grantees of the project after `after` in
   * ascending account ID order (disabled accounts included), each with every
   * role it holds there, and the project's revision. A caller that wants to
   * know of a next page passes one more than it releases. One statement reads
   * the rows: each account holds at most one row per project role there, so
   * `limit` times that many rows cover the first `limit` accounts whole.
   */
  page(projectId: string, after: string | null, limit: number): StoredProjectRolePage {
    const accounts = count(limit, ROLE_ADMINISTRATION_PAGE_LIMIT);
    const rows = this.database.prepare(`SELECT g.account_id AS accountId,p.kind AS kind,p.status AS status,g.role AS role
      FROM account_grants g JOIN remote_principals p ON p.id=g.account_id
      WHERE g.scope_kind='project' AND g.project_id=? AND p.kind IN ('human','agent') AND g.account_id>?
      ORDER BY g.account_id,${ROLE_ORDER},g.role LIMIT ?`)
      .all(text(projectId), after === null ? "" : text(after), accounts * PROJECT_ROLES) as Array<{ accountId: string; kind: string; status: string; role: string }>;
    const items: StoredProjectGrantee[] = [];
    for (const row of rows) {
      const last = items.at(-1);
      if (last && last.accountId === row.accountId) last.roles.push(row.role);
      else if (items.length < accounts) items.push({ accountId: row.accountId, kind: row.kind, status: row.status, roles: [row.role] });
      else break;
    }
    return { revision: readRoleRevision(this.database, "project", projectId), items };
  }

  /**
   * Grants or revokes one role in one immediate transaction. It re-reads every
   * precondition: the scope revision equals `expectedRevision` (also when the
   * change turns out redundant); the recipient is a human or agent account
   * and the project exists; a grant needs a recipient kind the role allows,
   * an active account, an active project and room under the grant cap; with
   * `protectLastAdmin`, revoking `admin` from an active human needs another
   * active human holding it (the rule of `account.disable`, so the two can
   * never together leave no active admin). Revoking needs neither an active
   * account nor an active project. A redundant change (already held, or not
   * held) writes nothing and keeps the revision. A change writes the grant
   * row (the step-58 triggers move the revision) and one audit row naming the
   * trusted author. A refused precondition throws and writes nothing; so
   * does any failure of a later statement, the fence and the audit included.
   */
  change(input: RoleChange): RoleChangeOutcome {
    const accountId = text(input.accountId), projectId = optionalText(input.projectId), role = text(input.role) as Role;
    const scope = scopeOf(role, projectId), expected = text(input.expectedRevision), at = text(input.at);
    const author = { principalId: text(input.author.principalId), authenticationMethod: text(input.author.authenticationMethod) };
    if (typeof input.grant !== "boolean" || typeof input.protectLastAdmin !== "boolean") throw new TypeError("Expected a flag.");
    return this.database.transaction((): RoleChangeOutcome => {
      const facts = this.facts(accountId, projectId, role);
      if (facts.revision !== expected) throw new RoleAdministrationConflict("revision_conflict");
      if (facts.kind === null) throw new RoleAdministrationConflict("account_not_found");
      if (facts.kind !== "human" && facts.kind !== "agent") throw new RoleAdministrationConflict("not_an_account");
      if (projectId !== null && facts.projectStatus === null) throw new RoleAdministrationConflict("project_not_found");
      if (input.grant) {
        const recipient = RECIPIENTS.get(role);
        if (recipient !== "any" && recipient !== facts.kind) throw new RoleAdministrationConflict("recipient_kind");
        if (facts.status !== "active") throw new RoleAdministrationConflict("account_inactive");
        if (projectId !== null && facts.projectStatus !== "active") throw new RoleAdministrationConflict("project_inactive");
        if (facts.held) return { changed: false, revision: facts.revision };
        if (facts.grantCount >= ROLE_ADMINISTRATION_GRANT_CAP) throw new RoleAdministrationConflict("grant_limit");
        this.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)")
          .run(accountId, role, scope, projectId, at);
      } else {
        if (!facts.held) return { changed: false, revision: facts.revision };
        if (input.protectLastAdmin && role === "admin" && facts.kind === "human" && facts.status === "active" && !facts.otherActiveAdmin) {
          throw new RoleAdministrationConflict("last_admin");
        }
        const removed = this.database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=? AND scope_kind=? AND project_id IS ?")
          .run(accountId, role, scope, projectId).changes;
        if (removed !== 1) throw new Error("Role revocation removed an unexpected number of grants.");
      }
      const revision = readRoleRevision(this.database, scope, scope === "project" ? projectId as string : accountId);
      if (revision === facts.revision) throw new Error("Role change did not move its revision.");
      const eventType = `${role === "admin" ? "admin_role" : "role"}.${input.grant ? "granted" : "revoked"}`;
      this.database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,?,?,?)").run(eventType, author.principalId,
        JSON.stringify({ accountId, kind: facts.kind, role, ...(projectId === null ? {} : { projectId }), authenticationMethod: author.authenticationMethod }), at);
      return { changed: true, revision };
    }).immediate();
  }
}

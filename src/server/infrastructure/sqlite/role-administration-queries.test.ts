import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { roleDefinitions, roles as contractRoles } from "@/shared/contracts/operations";
import { GRANT_ROLE_SCOPES, GRANT_ROLES } from "./account-grants-migration";
import { ACCOUNT_GRANTS_READ_LIMIT } from "./account-grants-queries";
import { ACCOUNT_ADMINISTRATION_GRANTS_LIMIT, AccountAdministrationQueries } from "./account-administration-queries";
import { ROLE_REVISION_ABSENT } from "./role-revision-migration";
import {
  ROLE_ADMINISTRATION_GRANT_CAP, ROLE_ADMINISTRATION_PAGE_LIMIT, ROLE_ADMINISTRATION_ROLES,
  RoleAdministrationConflict, RoleAdministrationQueries, type RoleChange,
} from "./role-administration-queries";

/**
 * D3-1b storage: role facts, the project grantee page and the grant or
 * revocation transaction over fresh databases at the supported schema (the
 * step-58 revision triggers included), on a connection with the no-op fence
 * observer so covered writes pass through every trigger. Synthetic IDs only.
 */
const AT = "2026-12-18T00:00:00.000Z";
const AUTHOR = { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" };
const HEX = /^[0-9a-f]{32}$/;
const fresh = () => {
  const database = unmanagedFixtureDatabase();
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  database.pragma("foreign_keys = ON");
  return database;
};
const project = (database: Database.Database, id: string, status = "active") =>
  database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,?,1,?,?)").run(id, `Project ${id}`, status, AT, AT);
const principal = (database: Database.Database, id: string, kind: string, status = "active") =>
  database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,?)").run(id, kind, status);
const rawGrant = (database: Database.Database, account: string, role: string, projectId: string | null) =>
  database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)").run(account, role, projectId === null ? "installation" : "project", projectId, AT);
const roleAudits = (database: Database.Database) => (database.prepare(
  "SELECT event_type,actor,details_json,created_at FROM controller_audit_events WHERE event_type LIKE 'role.%' OR event_type LIKE 'admin_role.%' ORDER BY id").all() as
  Array<{ event_type: string; actor: string; details_json: string; created_at: string }>).map(row => ({ ...row, details_json: JSON.parse(row.details_json) as unknown }));
const grants = (database: Database.Database) => database.prepare("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid").all();
const revisions = (database: Database.Database) => database.prepare("SELECT scope_kind,subject_id,revision FROM role_revisions ORDER BY scope_kind,subject_id").all();
const conflict = (code: string) => expect.objectContaining({ name: "RoleAdministrationConflict", code });

function world() {
  const database = fresh();
  const roles = new RoleAdministrationQueries(database), accounts = new AccountAdministrationQueries(database);
  const change = (input: Partial<RoleChange> & Pick<RoleChange, "accountId" | "role" | "expectedRevision">) =>
    roles.change({ projectId: null, grant: true, protectLastAdmin: true, at: AT, author: AUTHOR, ...input });
  /** Grants or revokes with the current revision of the scope. */
  const apply = (accountId: string, projectId: string | null, role: string, grant = true, protectLastAdmin = true) =>
    change({ accountId, projectId, role, grant, protectLastAdmin, expectedRevision: roles.facts(accountId, projectId, role).revision });
  return { database, roles, accounts, change, apply };
}

describe("role administration storage: facts and revisions", () => {
  it("keeps its role literal equal to the contract and the step-52 table, and its cap equal to the account read bounds", () => {
    expect(ROLE_ADMINISTRATION_ROLES.map(([role, scope, recipient]) => [role, scope, recipient]))
      .toEqual(contractRoles.map(role => [role, roleDefinitions[role].scope, roleDefinitions[role].recipient]));
    expect(ROLE_ADMINISTRATION_ROLES.map(([role, scope]) => [role, scope])).toEqual(GRANT_ROLE_SCOPES.map(([role, scope]) => [role, scope]));
    expect(ROLE_ADMINISTRATION_GRANT_CAP).toBe(ACCOUNT_GRANTS_READ_LIMIT);
    expect(ROLE_ADMINISTRATION_GRANT_CAP).toBe(ACCOUNT_ADMINISTRATION_GRANTS_LIMIT);
  });

  it("reads raw facts of a role change, '0' for a scope never changed, and refuses a malformed request before reading", () => {
    const { database, roles, apply } = world();
    try {
      project(database, "p-active"); project(database, "p-archived", "archived");
      principal(database, "h-1", "human"); principal(database, "a-1", "agent", "revoked"); principal(database, "w-1", "worker");
      expect(roles.facts("h-1", "p-active", "reader")).toEqual({
        kind: "human", status: "active", projectStatus: "active", revision: ROLE_REVISION_ABSENT, held: false, otherActiveAdmin: false, grantCount: 0,
      });
      expect(roles.facts("a-1", "p-archived", "operator")).toMatchObject({ kind: "agent", status: "revoked", projectStatus: "archived" });
      expect(roles.facts("w-1", "p-active", "reader")).toMatchObject({ kind: "worker", status: "active" });
      expect(roles.facts("nobody", "p-missing", "reader")).toEqual({
        kind: null, status: null, projectStatus: null, revision: "0", held: false, otherActiveAdmin: false, grantCount: 0,
      });
      expect(roles.facts("h-1", null, "admin")).toMatchObject({ projectStatus: null, revision: "0", held: false });
      expect(roles.adminRevision("h-1")).toBe("0");
      expect(roles.adminRevision("nobody")).toBe("0");

      expect(apply("h-1", "p-active", "operator")).toMatchObject({ changed: true });
      expect(apply("h-1", null, "admin")).toMatchObject({ changed: true });
      const projectFacts = roles.facts("h-1", "p-active", "operator"), adminFacts = roles.facts("h-1", null, "admin");
      expect(projectFacts).toMatchObject({ held: true, grantCount: 2 });
      expect(projectFacts.revision).toMatch(HEX);
      expect(adminFacts.revision).toMatch(HEX);
      expect(adminFacts.revision).not.toBe(projectFacts.revision);
      expect(roles.adminRevision("h-1")).toBe(adminFacts.revision);
      // The project revision covers every role of the project; the installation revision is the account's own.
      expect(roles.facts("a-1", "p-active", "reader").revision).toBe(projectFacts.revision);
      expect(roles.facts("w-1", null, "admin").revision).toBe("0");
      expect(roles.facts("w-1", null, "admin").otherActiveAdmin).toBe(true);
      expect(roles.facts("h-1", null, "admin").otherActiveAdmin).toBe(false);

      for (const [projectId, role] of [[null, "reader"], ["p-active", "admin"], ["p-active", "owner"], [null, "nonsense"]] as const) {
        expect(() => roles.facts("h-1", projectId, role)).toThrow(TypeError);
      }
      expect(() => roles.facts(1 as unknown as string, "p-active", "reader")).toThrow(TypeError);
      expect(() => roles.facts("h-1", 7 as unknown as string, "reader")).toThrow(TypeError);
    } finally { database.close(); }
  });

  it("checks the revision before anything else, even for a redundant change, and never lets an old revision through after A-B-A (project role)", () => {
    const { database, roles, change } = world();
    try {
      project(database, "p"); project(database, "q"); principal(database, "h", "human"); principal(database, "a", "agent");
      const granted = change({ accountId: "a", projectId: "p", role: "reader", expectedRevision: "0" });
      expect(granted.changed).toBe(true);
      expect(granted.revision).toMatch(HEX);
      expect(roles.facts("a", "p", "reader").revision).toBe(granted.revision);
      // Another project and the installation scope keep their revisions.
      expect(roles.facts("a", "q", "reader").revision).toBe("0");
      expect(roles.facts("h", null, "admin").revision).toBe("0");

      // A stale revision is refused for a redundant grant too, and for a revocation, an unknown account and a wrong recipient alike.
      const before = { grants: grants(database), revisions: revisions(database), audits: roleAudits(database) };
      expect(() => change({ accountId: "a", projectId: "p", role: "reader", expectedRevision: "0" })).toThrowError(conflict("revision_conflict"));
      expect(() => change({ accountId: "a", projectId: "p", role: "reader", grant: false, expectedRevision: "0" })).toThrowError(conflict("revision_conflict"));
      expect(() => change({ accountId: "nobody", projectId: "p", role: "reader", expectedRevision: "0" })).toThrowError(conflict("revision_conflict"));
      expect(() => change({ accountId: "a", projectId: "p", role: "maintainer", expectedRevision: "f".repeat(32) })).toThrowError(conflict("revision_conflict"));
      expect({ grants: grants(database), revisions: revisions(database), audits: roleAudits(database) }).toEqual(before);

      // A redundant change with the current revision: changed false, same revision, no audit.
      expect(change({ accountId: "a", projectId: "p", role: "reader", expectedRevision: granted.revision })).toEqual({ changed: false, revision: granted.revision });
      expect(change({ accountId: "a", projectId: "p", role: "secrets", grant: false, expectedRevision: granted.revision })).toEqual({ changed: false, revision: granted.revision });
      expect({ grants: grants(database), revisions: revisions(database), audits: roleAudits(database) }).toEqual(before);

      // A-B-A: revoke and grant again; the stored grant is as before, the revision is not.
      const revoked = change({ accountId: "a", projectId: "p", role: "reader", grant: false, expectedRevision: granted.revision });
      expect(revoked.changed).toBe(true);
      expect(revoked.revision).toMatch(HEX);
      expect(revoked.revision).not.toBe(granted.revision);
      expect(roles.facts("a", "p", "reader")).toMatchObject({ held: false, revision: revoked.revision });
      const again = change({ accountId: "a", projectId: "p", role: "reader", expectedRevision: revoked.revision });
      expect(again.changed).toBe(true);
      expect(new Set([granted.revision, revoked.revision, again.revision]).size).toBe(3);
      expect(() => change({ accountId: "a", projectId: "p", role: "reader", grant: false, expectedRevision: granted.revision })).toThrowError(conflict("revision_conflict"));
      expect(() => change({ accountId: "a", projectId: "p", role: "operator", expectedRevision: revoked.revision })).toThrowError(conflict("revision_conflict"));
      expect(grants(database)).toEqual([{ account_id: "a", role: "reader", scope_kind: "project", project_id: "p" }]);
      expect(roleAudits(database).map(row => row.event_type)).toEqual(["role.granted", "role.revoked", "role.granted"]);
    } finally { database.close(); }
  });

  it("keeps an installation revision per account, refuses an old one after A-B-A, and adminRevision answers the same revision", () => {
    const { database, roles, change } = world();
    try {
      principal(database, "h-1", "human"); principal(database, "h-2", "human");
      const first = change({ accountId: "h-1", role: "admin", expectedRevision: roles.adminRevision("h-1") });
      expect(first.changed).toBe(true);
      expect(roles.adminRevision("h-1")).toBe(first.revision);
      expect(roles.adminRevision("h-2")).toBe("0");
      expect(change({ accountId: "h-2", role: "admin", expectedRevision: "0" }).changed).toBe(true);
      // Granting h-2 did not move h-1's revision.
      expect(roles.adminRevision("h-1")).toBe(first.revision);
      const revoked = change({ accountId: "h-1", role: "admin", grant: false, expectedRevision: first.revision });
      const regranted = change({ accountId: "h-1", role: "admin", expectedRevision: revoked.revision });
      expect(new Set(["0", first.revision, revoked.revision, regranted.revision]).size).toBe(4);
      expect(roles.adminRevision("h-1")).toBe(regranted.revision);
      expect(roles.facts("h-1", null, "admin").revision).toBe(regranted.revision);
      for (const stale of ["0", first.revision, revoked.revision]) {
        expect(() => change({ accountId: "h-1", role: "admin", grant: false, expectedRevision: stale })).toThrowError(conflict("revision_conflict"));
        expect(() => change({ accountId: "h-1", role: "admin", expectedRevision: stale })).toThrowError(conflict("revision_conflict"));
      }
      expect(roleAudits(database).map(row => [row.event_type, (row.details_json as { accountId: string }).accountId]))
        .toEqual([["admin_role.granted", "h-1"], ["admin_role.granted", "h-2"], ["admin_role.revoked", "h-1"], ["admin_role.granted", "h-1"]]);
    } finally { database.close(); }
  });
});

describe("role administration storage: writes", () => {
  it("writes one audit row per change naming the trusted author, not the target, with the event of the role's scope", () => {
    const { database, apply } = world();
    try {
      project(database, "p"); principal(database, "h", "human"); principal(database, "author-h", "human");
      const author = { principalId: "author-h", authenticationMethod: "better_auth_session" };
      const roles = new RoleAdministrationQueries(database);
      roles.change({ accountId: "h", projectId: "p", role: "maintainer", grant: true, expectedRevision: "0", protectLastAdmin: true, at: AT, author });
      apply("h", null, "admin");
      apply("h", "p", "maintainer", false);
      apply("h", null, "admin", false, false);
      expect(roleAudits(database)).toEqual([
        { event_type: "role.granted", actor: "author-h", created_at: AT, details_json: { accountId: "h", kind: "human", role: "maintainer", projectId: "p", authenticationMethod: "better_auth_session" } },
        { event_type: "admin_role.granted", actor: OPERATOR_PRINCIPAL_ID, created_at: AT, details_json: { accountId: "h", kind: "human", role: "admin", authenticationMethod: "local_lock" } },
        { event_type: "role.revoked", actor: OPERATOR_PRINCIPAL_ID, created_at: AT, details_json: { accountId: "h", kind: "human", role: "maintainer", projectId: "p", authenticationMethod: "local_lock" } },
        { event_type: "admin_role.revoked", actor: OPERATOR_PRINCIPAL_ID, created_at: AT, details_json: { accountId: "h", kind: "human", role: "admin", authenticationMethod: "local_lock" } },
      ]);
      expect(database.prepare("SELECT granted_at FROM account_grants").all()).toEqual([]);
      apply("h", "p", "reader");
      expect(database.prepare("SELECT granted_at FROM account_grants").all()).toEqual([{ granted_at: AT }]);
    } finally { database.close(); }
  });

  it("enforces recipient kinds, active recipient and project for a grant, and lets a revocation reach a disabled account or an archived project", () => {
    const { database, roles, change, apply } = world();
    try {
      project(database, "p"); project(database, "archived", "archived");
      principal(database, "h", "human"); principal(database, "a", "agent"); principal(database, "off", "human", "revoked"); principal(database, "w", "worker");
      const refused = (accountId: string, projectId: string | null, role: string, code: string) =>
        expect(() => apply(accountId, projectId, role)).toThrowError(conflict(code));
      const before = { grants: grants(database), revisions: revisions(database), audits: roleAudits(database) };
      refused("a", "p", "maintainer", "recipient_kind");
      refused("a", null, "admin", "recipient_kind");
      refused("h", "p", "executor", "recipient_kind");
      refused("off", "p", "reader", "account_inactive");
      refused("off", null, "admin", "account_inactive");
      refused("h", "archived", "reader", "project_inactive");
      refused("nobody", "p", "reader", "account_not_found");
      refused("w", "p", "reader", "not_an_account");
      refused(OPERATOR_PRINCIPAL_ID, null, "admin", "not_an_account");
      refused("h", "missing", "reader", "project_not_found");
      expect(() => change({ accountId: "h", projectId: "p", role: "admin", expectedRevision: "0" })).toThrow(TypeError);
      expect(() => change({ accountId: "h", projectId: null, role: "reader", expectedRevision: "0" })).toThrow(TypeError);
      expect(() => change({ accountId: "h", projectId: "p", role: "reader", expectedRevision: 0 as unknown as string })).toThrow(TypeError);
      expect(() => change({ accountId: "h", projectId: "p", role: "reader", expectedRevision: "0", grant: "yes" as unknown as boolean })).toThrow(TypeError);
      expect({ grants: grants(database), revisions: revisions(database), audits: roleAudits(database) }).toEqual(before);

      // Every role its recipient may hold: reader, operator and secrets for both kinds.
      for (const role of ["reader", "operator", "secrets", "executor"]) expect(apply("a", "p", role).changed).toBe(true);
      for (const role of ["reader", "operator", "maintainer", "secrets"]) expect(apply("h", "p", role).changed).toBe(true);

      // Revocation: the account is disabled and the project archived afterwards; both revocations still apply.
      database.prepare("UPDATE remote_principals SET status='revoked' WHERE id='a'").run();
      database.prepare("UPDATE knowledge_projects SET status='archived' WHERE id='p'").run();
      expect(apply("a", "p", "executor", false).changed).toBe(true);
      expect(apply("h", "p", "maintainer", false).changed).toBe(true);
      // An inconsistent stored row (written raw) can still be revoked; a revocation checks no recipient kind.
      rawGrant(database, "a", "admin", null);
      expect(apply("a", null, "admin", false).changed).toBe(true);
      // A redundant grant to a disabled account is still a refused grant.
      expect(() => apply("a", "p", "reader")).toThrowError(conflict("account_inactive"));
      expect(roles.facts("a", "p", "reader").held).toBe(true);
    } finally { database.close(); }
  });

  it("caps an account at the account read bound of grants, counting every scope", () => {
    expect(ROLE_ADMINISTRATION_GRANT_CAP).toBe(ACCOUNT_GRANTS_READ_LIMIT);
    const projectRoles = GRANT_ROLE_SCOPES.filter(([, scope]) => scope === "project").map(([role]) => role);
    const { database, roles, apply } = world();
    try {
      principal(database, "busy", "human");
      database.transaction(() => {
        rawGrant(database, "busy", "admin", null);
        let rows = 1;
        for (let index = 0; rows < ROLE_ADMINISTRATION_GRANT_CAP; index++) {
          const id = `project-${String(index).padStart(5, "0")}`;
          project(database, id);
          for (const role of projectRoles) if (rows < ROLE_ADMINISTRATION_GRANT_CAP) { rawGrant(database, "busy", role, id); rows++; }
        }
      })();
      project(database, "one-more");
      expect(roles.facts("busy", "one-more", "reader").grantCount).toBe(ROLE_ADMINISTRATION_GRANT_CAP);
      expect(() => apply("busy", "one-more", "reader")).toThrowError(conflict("grant_limit"));
      // A redundant grant at the cap is not refused, and a revocation makes room.
      expect(apply("busy", "project-00000", "reader").changed).toBe(false);
      expect(apply("busy", "project-00000", "reader", false).changed).toBe(true);
      expect(apply("busy", "one-more", "reader").changed).toBe(true);
      expect(new AccountAdministrationQueries(database).grants("busy")).toHaveLength(ROLE_ADMINISTRATION_GRANT_CAP);
    } finally { database.close(); }
  });

  it("protects the last active human admin on revocation and on disable alike, in either order, except for the trusted operator", () => {
    const { database, roles, accounts, apply } = world();
    const disable = (id: string, protectLastAdmin = true) => accounts.disable(id, { protectLastAdmin, at: AT, sessionLimit: 10, author: AUTHOR });
    try {
      for (const id of ["h-1", "h-2", "h-3"]) principal(database, id, "human");
      principal(database, "a", "agent");
      apply("h-1", null, "admin"); apply("h-2", null, "admin");
      // An agent row holding admin (inconsistent, raw) never counts as another active admin.
      rawGrant(database, "a", "admin", null);

      // Revocation first: h-1 loses admin, then neither revoking nor disabling h-2 passes.
      expect(apply("h-1", null, "admin", false).changed).toBe(true);
      const before = { grants: grants(database), revisions: revisions(database), audits: roleAudits(database) };
      expect(roles.facts("h-2", null, "admin").otherActiveAdmin).toBe(false);
      expect(() => apply("h-2", null, "admin", false)).toThrowError(conflict("last_admin"));
      expect(() => disable("h-2")).toThrowError(expect.objectContaining({ code: "last_admin" }));
      expect({ grants: grants(database), revisions: revisions(database), audits: roleAudits(database) }).toEqual(before);

      // Disable first: with h-3 an admin too, h-3 is disabled; then h-2's admin is the last active one again.
      apply("h-3", null, "admin");
      expect(disable("h-3")).toMatchObject({ changed: true });
      expect(() => apply("h-2", null, "admin", false)).toThrowError(conflict("last_admin"));
      // A disabled admin's role is not protected: it is not an active admin.
      expect(apply("h-3", null, "admin", false).changed).toBe(true);
      // A redundant revocation is never refused as the last admin.
      expect(apply("h-1", null, "admin", false).changed).toBe(false);

      // The trusted live operator may revoke the last admin; afterwards no active human admin remains.
      expect(apply("h-2", null, "admin", false, false).changed).toBe(true);
      expect(database.prepare(`SELECT g.account_id FROM account_grants g JOIN remote_principals p ON p.id=g.account_id
        WHERE g.role='admin' AND p.kind='human' AND p.status='active'`).all()).toEqual([]);
      // The protection is only for admin: the last holder of a project role is never protected.
      project(database, "p"); apply("h-2", "p", "maintainer");
      expect(apply("h-2", "p", "maintainer", false).changed).toBe(true);
    } finally { database.close(); }
  });

  it("rolls the grant, the revision and the audit back together when the audit or the fence refuses", () => {
    const { database, roles, apply } = world();
    try {
      project(database, "p"); principal(database, "h", "human");
      apply("h", "p", "reader");
      const snapshot = () => ({ grants: grants(database), revisions: revisions(database), audits: roleAudits(database) });
      const before = snapshot();

      database.exec("CREATE TRIGGER refuse_role_audit BEFORE INSERT ON controller_audit_events WHEN NEW.event_type LIKE '%role.%' BEGIN SELECT RAISE(ABORT,'audit refused'); END");
      expect(() => apply("h", "p", "operator")).toThrow("audit refused");
      expect(() => apply("h", "p", "reader", false)).toThrow("audit refused");
      expect(() => apply("h", null, "admin")).toThrow("audit refused");
      expect(snapshot()).toEqual(before);
      database.exec("DROP TRIGGER refuse_role_audit");

      // The fence refuses every covered write: the grant table's own fence trigger fails the transaction.
      // The same arity as the trigger call, so this replaces the observer rather than adding an overload.
      database.function("worktree_security_epoch", (observed: unknown) => { void observed; throw new Error("fence refused"); });
      expect(() => apply("h", "p", "operator")).toThrow("fence refused");
      expect(() => apply("h", "p", "reader", false)).toThrow("fence refused");
      expect(snapshot()).toEqual(before);
      expect(database.inTransaction).toBe(false);
      database.function("worktree_security_epoch", (observed: unknown) => { void observed; return randomBytes(32).toString("hex"); });

      // A revision conflict inside the transaction writes nothing either, and the connection is reusable.
      const current = roles.facts("h", "p", "reader").revision;
      expect(apply("h", "p", "operator").changed).toBe(true);
      expect(() => roles.change({ accountId: "h", projectId: "p", role: "secrets", grant: true, expectedRevision: current, protectLastAdmin: true, at: AT, author: AUTHOR }))
        .toThrowError(RoleAdministrationConflict);
      expect(roleAudits(database).map(row => row.event_type)).toEqual(["role.granted", "role.granted"]);
    } finally { database.close(); }
  });
});

describe("role administration storage: project page", () => {
  it("lists human and agent grantees of one project in ascending ID order after the cursor, disabled ones included, roles in contract order", () => {
    const { database, roles, apply } = world();
    try {
      project(database, "p"); project(database, "other");
      principal(database, "b-agent", "agent"); principal(database, "a-human", "human"); principal(database, "c-off", "human");
      principal(database, "d-agent", "agent"); principal(database, "e-worker", "worker"); principal(database, "f-other", "human");
      for (const role of ["secrets", "reader", "maintainer", "operator"]) apply("a-human", "p", role);
      for (const role of ["executor", "reader"]) apply("b-agent", "p", role);
      apply("c-off", "p", "operator"); apply("d-agent", "p", "secrets"); apply("f-other", "other", "reader"); apply("a-human", null, "admin");
      database.prepare("UPDATE remote_principals SET status='revoked' WHERE id='c-off'").run();
      // A worker row with a raw grant is not a grantee the page releases.
      rawGrant(database, "e-worker", "reader", "p");
      const revision = roles.facts("a-human", "p", "reader").revision;

      const all = roles.page("p", null, ROLE_ADMINISTRATION_PAGE_LIMIT);
      expect(all).toEqual({ revision, items: [
        { accountId: "a-human", kind: "human", status: "active", roles: ["reader", "operator", "maintainer", "secrets"] },
        { accountId: "b-agent", kind: "agent", status: "active", roles: ["reader", "executor"] },
        { accountId: "c-off", kind: "human", status: "revoked", roles: ["operator"] },
        { accountId: "d-agent", kind: "agent", status: "active", roles: ["secrets"] },
      ] });
      for (const item of all.items) expect(item.roles).toEqual([...item.roles].sort((x, y) => GRANT_ROLES.indexOf(x as never) - GRANT_ROLES.indexOf(y as never)));
      // Pages: a caller asking for one more than it releases sees the lookahead; whole accounts only, never a split one.
      expect(roles.page("p", null, 2).items.map(item => [item.accountId, item.roles.length])).toEqual([["a-human", 4], ["b-agent", 2]]);
      expect(roles.page("p", null, 1).items).toEqual([all.items[0]]);
      expect(roles.page("p", "a-human", 2).items.map(item => item.accountId)).toEqual(["b-agent", "c-off"]);
      expect(roles.page("p", "b", 3).items.map(item => item.accountId)).toEqual(["b-agent", "c-off", "d-agent"]);
      expect(roles.page("p", "d-agent", 3)).toEqual({ revision, items: [] });
      expect(roles.page("other", null, 5).items.map(item => item.accountId)).toEqual(["f-other"]);
      expect(roles.page("missing", null, 5)).toEqual({ revision: "0", items: [] });
      for (const limit of [0, -1, 1.5, ROLE_ADMINISTRATION_PAGE_LIMIT + 1, Number.NaN]) expect(() => roles.page("p", null, limit)).toThrow(TypeError);
      expect(() => roles.page("p", 3 as unknown as string, 2)).toThrow(TypeError);
      // The page's revision moves with every change on the project, and only then.
      apply("d-agent", "p", "secrets", false);
      const moved = roles.page("p", null, 5);
      expect(moved.revision).not.toBe(revision);
      expect(moved.items.map(item => item.accountId)).toEqual(["a-human", "b-agent", "c-off"]);
      apply("f-other", "other", "operator");
      expect(roles.page("p", null, 5).revision).toBe(moved.revision);
    } finally { database.close(); }
  });

  it("pages many grantees stably: every account once, in order, across cursors", () => {
    const { database, roles } = world();
    try {
      project(database, "p");
      const ids = Array.from({ length: 57 }, (_, index) => `acct-${String((index * 37) % 57).padStart(3, "0")}`);
      database.transaction(() => {
        for (const [index, id] of ids.entries()) {
          principal(database, id, index % 2 === 0 ? "human" : "agent");
          for (const role of index % 3 === 0 ? ["operator", "reader"] : ["reader"]) rawGrant(database, id, role, "p");
        }
      })();
      const seen: string[] = [];
      let after: string | null = null;
      for (;;) {
        const page = roles.page("p", after, 10 + 1);
        const released = page.items.slice(0, 10);
        seen.push(...released.map(item => item.accountId));
        if (page.items.length <= 10) break;
        after = released.at(-1)!.accountId;
      }
      expect(seen).toEqual([...ids].sort());
    } finally { database.close(); }
  });
});

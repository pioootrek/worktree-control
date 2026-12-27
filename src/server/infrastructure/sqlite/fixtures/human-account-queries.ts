import type Database from "better-sqlite3";
import { assertNotReservedOperator, type Principal } from "@/server/modules/identity";
import type { HumanKnowledgeMembership, HumanKnowledgeSet, HumanKnowledgeRevoke, HumanMembershipPage } from "./human-memberships";
import { KnowledgeAuthorityQueries } from "./knowledge-authority-queries";

export class HumanAccountError extends Error {
  constructor(readonly code: "principal_unavailable" | "membership_revision_conflict" | "invalid_input") {
    super(code === "membership_revision_conflict" ? "Human membership revision changed; inspect current state." :
      code === "principal_unavailable" ? "The requested active human principal is unavailable." : "Invalid human account operation.");
  }
}

/**
 * Test-only: human accounts and their Knowledge memberships as earlier
 * releases stored them. Accounts are created by `account.create`, and an
 * account's access comes from its roles; no product code reads or writes
 * these memberships outside the explicit upgrade. Grant, binding and audit
 * commit together, on the revision the caller expects.
 */
export class HumanAccountQueries {
  private readonly identity: KnowledgeAuthorityQueries;
  constructor(private readonly database: Database.Database) { this.identity = new KnowledgeAuthorityQueries(database); }
  /** An active human row alone: no credential, grant, role or enrollment. */
  createHumanPrincipal(principal: Principal, actor: string): void {
    if (principal.kind !== "human" || principal.status !== "active") throw new HumanAccountError("invalid_input");
    assertNotReservedOperator(principal);
    this.database.transaction(() => {
      this.database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'human','active')").run(principal.id);
      this.audit("identity.human_created", actor, { principalId: principal.id });
    }).immediate();
  }
  listHumanMemberships(page: HumanMembershipPage) {
    const principal = this.human(page.principalId);
    const rows = this.database.prepare("SELECT project_id FROM knowledge_role_bindings WHERE principal_id=? AND project_id>? ORDER BY project_id LIMIT ?")
      .all(page.principalId, page.after ?? "", page.limit + 1) as Array<{ project_id: string }>;
    return { items: rows.slice(0, page.limit).map(row => this.membership(principal, row.project_id)), nextAfter: rows.length > page.limit ? rows[page.limit - 1].project_id : null };
  }
  saveHumanMembership(input: HumanKnowledgeSet | HumanKnowledgeRevoke, actor: string, now: string): HumanKnowledgeMembership {
    return this.database.transaction(() => {
      const principal = this.human(input.principalId);
      if (principal.status !== "active") throw new HumanAccountError("principal_unavailable");
      const projectId = input.scope.id, project = this.identity.getKnowledgeProject(projectId);
      const current = this.identity.getKnowledgeRoleBinding(principal.id, projectId);
      if ((current?.revision ?? 0) !== input.expectedRevision) throw new HumanAccountError("membership_revision_conflict");
      const set = "role" in input;
      if (!project || (set && project.status !== "active")) throw new HumanAccountError("invalid_input");
      if (!set && (!current || current.revokedAt !== null)) throw new HumanAccountError("membership_revision_conflict");
      const grant = this.identity.getKnowledgeProjectGrant(principal.id, projectId);
      const permissions = set ? [...input.permissions].sort() : grant?.permissions ?? [];
      const role = set ? input.role : current?.role, revokedAt = set ? null : now;
      if (!role) throw new HumanAccountError("membership_revision_conflict");
      this.database.prepare(`INSERT INTO knowledge_project_grants(principal_id,project_id,permissions_json,revoked_at) VALUES(?,?,?,?)
        ON CONFLICT(principal_id,project_id) DO UPDATE SET permissions_json=excluded.permissions_json,revoked_at=excluded.revoked_at`)
        .run(principal.id, projectId, JSON.stringify(permissions), revokedAt);
      this.database.prepare(`INSERT INTO knowledge_role_bindings(principal_id,project_id,role,revision,updated_at,revoked_at) VALUES(?,?,?,?,?,?)
        ON CONFLICT(principal_id,project_id) DO UPDATE SET role=excluded.role,revision=excluded.revision,updated_at=excluded.updated_at,revoked_at=excluded.revoked_at`)
        .run(principal.id, projectId, role, input.expectedRevision + 1, now, revokedAt);
      this.audit("knowledge.human_membership_saved", actor, { principalId: principal.id, scope: input.scope, oldRole: current?.role ?? null,
        role, oldRevision: input.expectedRevision, revision: input.expectedRevision + 1, permissions, revokedAt });
      return this.membership(principal, projectId);
    }).immediate();
  }
  private human(id: string): Principal {
    const principal = this.identity.getPrincipal(id);
    if (principal?.kind !== "human") throw new HumanAccountError("principal_unavailable");
    return principal;
  }
  private membership(principal: Principal, projectId: string): HumanKnowledgeMembership {
    const binding = this.identity.getKnowledgeRoleBinding(principal.id, projectId);
    if (!binding) throw new HumanAccountError("invalid_input");
    const grant = this.identity.getKnowledgeProjectGrant(principal.id, projectId);
    return { principalId: principal.id, scope: { kind: "knowledge-project", id: projectId }, role: binding.role,
      revision: binding.revision, updatedAt: binding.updatedAt, revokedAt: binding.revokedAt,
      grant: grant && { permissions: grant.permissions, revokedAt: grant.revokedAt } };
  }
  private audit(event: string, actor: string, details: unknown) {
    this.database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,?,?,?)")
      .run(event, actor, JSON.stringify(details), new Date().toISOString());
  }
}

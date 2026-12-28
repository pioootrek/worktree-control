import type { KnowledgePermission } from "@/shared/contracts/authorization";
import type { KnowledgeProjectRuntimeLink } from "@/server/modules/identity";
import type Database from "better-sqlite3";
import { IdentityQueries } from "../identity-queries";
import { assertNotReservedOperatorId } from "./reserved-operator-id";

export interface KnowledgeProjectGrant {
  principalId: string;
  projectId: string;
  permissions: KnowledgePermission[];
  revokedAt: string | null;
}
export type KnowledgeRole = "reader" | "operator" | "manager";
export interface KnowledgeRoleBinding {
  principalId: string;
  projectId: string;
  role: KnowledgeRole;
  revision: number;
  updatedAt: string;
  revokedAt: string | null;
}

type GrantRow = { principal_id: string; project_id: string; permissions_json: string; revoked_at: string | null };
type RuntimeLinkRow = { knowledge_project_id: string; runtime_project_id: string | null; linked_at: string; unlinked_at: string | null };

const mapGrant = (row: GrantRow): KnowledgeProjectGrant => ({
  principalId: row.principal_id, projectId: row.project_id,
  permissions: JSON.parse(row.permissions_json) as KnowledgePermission[], revokedAt: row.revoked_at,
});
const BINDING = `SELECT principal_id AS principalId, project_id AS projectId, role, revision,
  updated_at AS updatedAt, revoked_at AS revokedAt FROM knowledge_role_bindings`;

/**
 * Test-only reader and writer of the Knowledge grants, role bindings and
 * runtime links earlier releases stored. The product reads these rows only in
 * the explicit upgrade and decides nothing from them, so tests of that
 * history write them here, with the checks and the audit events of the
 * release that wrote them.
 */
export class KnowledgeAuthorityQueries extends IdentityQueries {
  constructor(private readonly rows: Database.Database) { super(rows); }

  getKnowledgeProjectGrant(principalId: string, projectId: string): KnowledgeProjectGrant | null {
    const row = this.rows.prepare(`SELECT principal_id, project_id, permissions_json, revoked_at
      FROM knowledge_project_grants WHERE principal_id = ? AND project_id = ?`).get(principalId, projectId) as GrantRow | undefined;
    return row ? mapGrant(row) : null;
  }

  listKnowledgeProjectGrants(principalId: string): KnowledgeProjectGrant[] {
    return (this.rows.prepare(`SELECT principal_id, project_id, permissions_json, revoked_at
      FROM knowledge_project_grants WHERE principal_id = ? ORDER BY project_id`).all(principalId) as GrantRow[]).map(mapGrant);
  }

  saveKnowledgeProjectGrant(grant: KnowledgeProjectGrant, actor: string): void {
    assertNotReservedOperatorId(grant.principalId);
    if (this.getPrincipal(grant.principalId)?.kind === "human") throw new Error("Use atomic human membership operations.");
    const permissions = [...new Set(grant.permissions)].sort();
    this.rows.transaction(() => {
      this.rows.prepare(`INSERT INTO knowledge_project_grants(principal_id, project_id, permissions_json, revoked_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(principal_id, project_id) DO UPDATE SET
        permissions_json = excluded.permissions_json, revoked_at = excluded.revoked_at`)
        .run(grant.principalId, grant.projectId, JSON.stringify(permissions), grant.revokedAt);
      this.record("knowledge.grant_saved", actor, { principalId: grant.principalId, projectId: grant.projectId, permissions, revokedAt: grant.revokedAt });
    })();
  }

  getKnowledgeRoleBinding(principalId: string, projectId: string): KnowledgeRoleBinding | null {
    return (this.rows.prepare(`${BINDING} WHERE principal_id=? AND project_id=?`).get(principalId, projectId) as KnowledgeRoleBinding | undefined) ?? null;
  }

  listKnowledgeRoleBindings(principalId: string): KnowledgeRoleBinding[] {
    return this.rows.prepare(`${BINDING} WHERE principal_id=? ORDER BY project_id`).all(principalId) as KnowledgeRoleBinding[];
  }

  saveKnowledgeRoleBinding(binding: KnowledgeRoleBinding, expectedRevision: number, actor: string): boolean {
    assertNotReservedOperatorId(binding.principalId);
    if (this.getPrincipal(binding.principalId)?.kind === "human") throw new Error("Use atomic human membership operations.");
    return this.rows.transaction(() => {
      const current = this.getKnowledgeRoleBinding(binding.principalId, binding.projectId);
      if ((current?.revision ?? 0) !== expectedRevision || binding.revision !== expectedRevision + 1) return false;
      this.rows.prepare(`INSERT INTO knowledge_role_bindings(principal_id,project_id,role,revision,updated_at,revoked_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(principal_id,project_id) DO UPDATE SET
        role=excluded.role, revision=excluded.revision, updated_at=excluded.updated_at, revoked_at=excluded.revoked_at`)
        .run(binding.principalId, binding.projectId, binding.role, binding.revision, binding.updatedAt, binding.revokedAt);
      this.record("knowledge.role_saved", actor, binding);
      return true;
    }).immediate();
  }

  getKnowledgeProjectRuntimeLink(projectId: string): KnowledgeProjectRuntimeLink | null {
    const row = this.rows.prepare(`SELECT knowledge_project_id, runtime_project_id, linked_at, unlinked_at
      FROM knowledge_project_runtime_links WHERE knowledge_project_id = ?`).get(projectId) as RuntimeLinkRow | undefined;
    return row ? { projectId: row.knowledge_project_id, runtimeProjectId: row.runtime_project_id, linkedAt: row.linked_at, unlinkedAt: row.unlinked_at } : null;
  }

  private record(event: string, actor: string, details: unknown): void {
    this.rows.prepare("INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES (?, ?, ?, ?)")
      .run(event, actor, JSON.stringify(details), new Date().toISOString());
  }
}

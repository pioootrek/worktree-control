import type {
  IdentityStore,
  KnowledgeProject,
  Principal,
} from "@/server/modules/identity";
import { assertNotReservedOperator, OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/server/modules/identity";
import Database from "better-sqlite3";

type KnowledgeProjectRow = {
  id: string;
  name: string;
  status: KnowledgeProject["status"];
  revision: number;
  created_at: string;
  updated_at: string;
};

/**
 * Borrows the controller's singleton connection and never owns database lifecycle.
 *
 * Principals here are accounts. The reserved operator author (schema step 56)
 * is provenance only: the account readers never return it, so no credential
 * check, issuance or role path can resolve it, and the writer refuses it
 * before touching anything ({@link assertNotReservedOperator}). The schema's
 * guards refuse a direct write as well.
 *
 * Owner principals and owner sessions are historical (D3-1a): their rows stay
 * readable, but nothing here creates or changes an owner principal.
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

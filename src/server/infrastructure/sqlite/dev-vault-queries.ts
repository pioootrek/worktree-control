import type Database from "better-sqlite3";
import type { DevVaultReplacement, DevVaultSnapshot, DevVaultStore } from "@/server/modules/dev-vault";

/** Uses the controller's existing owned connection; never opens another database. */
export class DevVaultQueries implements DevVaultStore {
  constructor(private readonly database: Database.Database) {}
  load(projectId: string): DevVaultSnapshot | null {
    return this.database.prepare("SELECT version,ciphertext FROM dev_environment_vaults WHERE project_id=?").get(projectId) as DevVaultSnapshot | undefined ?? null;
  }
  registrations(): string[] {
    return this.database.prepare("SELECT project_id FROM dev_environment_vaults ORDER BY project_id").pluck().all() as string[];
  }
  commit(projectId: string, expectedVersion: number, ciphertext: string): boolean {
    return this.database.transaction(() => {
      if (expectedVersion > 0) return this.update({ projectId, expectedVersion, ciphertext });
      if (!this.database.prepare("SELECT 1 FROM projects WHERE id=?").get(projectId)) return false;
      return this.database.prepare("INSERT OR IGNORE INTO dev_environment_vaults(project_id,version,ciphertext) VALUES(?,1,?)")
        .run(projectId, ciphertext).changes === 1;
    }).immediate();
  }
  replace(replacements: readonly DevVaultReplacement[]): boolean {
    const refused = new Error("dev_vault_version");
    try {
      this.database.transaction(() => { for (const replacement of replacements) if (!this.update(replacement)) throw refused; }).immediate();
      return true;
    } catch (error) {
      if (error === refused) return false;
      throw error;
    }
  }
  private update({ projectId, expectedVersion, ciphertext }: DevVaultReplacement): boolean {
    return this.database.prepare("UPDATE dev_environment_vaults SET version=version+1,ciphertext=? WHERE project_id=? AND version=?")
      .run(ciphertext, projectId, expectedVersion).changes === 1;
  }
}

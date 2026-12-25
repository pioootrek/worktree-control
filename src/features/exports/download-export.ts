import type { UserBackupResult } from "@/shared/contracts/user-backup-results";
import { exportFileName } from "./exports-model";

/** Gives one export to the browser as a file. */
export function downloadExport(artifact: UserBackupResult<"user_backup.artifact">): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(artifact, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = exportFileName(artifact.data.project.name, artifact.dueAt);
  link.click();
  URL.revokeObjectURL(url);
}

import { statfsSync } from "node:fs";
import { dirname } from "node:path";

import { ProviderAdminError } from "../server/modules/authentication";
import type { AppPaths } from "../server/paths";

const NO_SPACE = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL"]);

/** Whether `error`, or a failure it was caused by, says that a write found no space. */
export function outOfSpace(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    if (NO_SPACE.has(String((current as { code?: unknown }).code))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Whether a file system of the installation has nothing left for this user. A failure may have lost its own cause. */
export function installationFull(paths: Pick<AppPaths, "databasePath" | "controllerLockPath">): boolean {
  return [paths.databasePath, paths.controllerLockPath].some((path) => {
    try { const { blocks, bavail } = statfsSync(dirname(path)); return blocks > 0 && bavail <= 0; } catch { return false; }
  });
}

/**
 * The refusal of an `auth` command that could not begin because the disk is full; null for any other failure. It names
 * the storage and the one step there is, instead of a provider that was never asked.
 */
export function diskFullRefusal(error: unknown, full = outOfSpace(error)): ProviderAdminError | null {
  if (!full) return null;
  const refusal = new ProviderAdminError("database_unavailable");
  refusal.message = "The disk that holds the controller's data is full, so the command could not run. Free some space and run it again. "
    + "A running controller then continues by itself; do not establish or resume the security fence because of a full disk.";
  return refusal;
}

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readPrivateBoundedFile } from "../../private-storage";

/**
 * The backups module's restore handoff (`<database>.backup-operations/handoff.json`,
 * written by `restore-operations.ts`), as the security fence observes it
 * without importing that module: read-only, without repairing or syncing
 * anything, and failing closed. The fence needs two facts only: whether a
 * handoff is unfinished, and whether the record changed between two
 * observations.
 *
 * `pending` is true for every state other than the terminal ones that
 * `assertNoUnfinishedBackupHandoff` accepts (`verified`, `failed`,
 * `interrupted`), so `requested`, `maintenance` and `executing` are pending, and
 * so is a record whose state cannot be read from its payload. `digest` covers
 * the record's exact bytes. An unreadable or unsafe record throws; the caller
 * refuses. The bound is the backups module's record bound.
 */
export interface RestoreHandoffObservation { readonly pending: boolean; readonly digest: string }
const HANDOFF_LIMIT = 4 * 1024 * 1024;
const TERMINAL = new Set(["verified", "failed", "interrupted"]);
export function observeRestoreHandoff(database: string): RestoreHandoffObservation {
  const directory = `${database}.backup-operations`, file = join(directory, "handoff.json");
  if (!existsSync(directory) || !existsSync(file)) return { pending: false, digest: "absent" };
  const bytes = readPrivateBoundedFile(file, HANDOFF_LIMIT);
  let state: unknown;
  try { state = (JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as { payload?: { state?: unknown } })?.payload?.state; }
  catch { state = undefined; }
  return { pending: typeof state !== "string" || !TERMINAL.has(state), digest: createHash("sha256").update(bytes).digest("hex") };
}

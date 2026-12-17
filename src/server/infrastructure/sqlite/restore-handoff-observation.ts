import { createHash } from "node:crypto";
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { readPrivateBoundedFile } from "../../private-storage";
import { parseBoundedJsonBytes } from "./backup-validation";
import { BACKUP_RECORD_LIMIT, FINISHED_RESTORE_HANDOFF_STATES, parseBackupRecord, restoreHandoffSchema } from "./restore-handoff-record";

/**
 * The backups module's restore handoff (`<database>.backup-operations/handoff.json`,
 * written by `restore-operations.ts`), as the security fence observes it
 * without importing that module: passive (it repairs, syncs and writes
 * nothing) and failing closed. The fence needs two facts only: whether a
 * handoff is unfinished, and whether the record changed between two
 * observations.
 *
 * Only true absence (`ENOENT` for the directory or the record) is absent.
 * Anything present must be the backups module's own record: a private,
 * unaliased regular file within the record bound, unambiguous JSON, the
 * `{ payload, sha256 }` envelope with the payload's canonical checksum
 * (`recordHash`), and a payload the backups module's own handoff schema
 * accepts (both formats, with format 2's authority rules). Anything else, a
 * read error included, throws, and the caller refuses: a corrupt, incomplete
 * or unsafe record never authorizes a confirmation or offers automatic
 * recovery.
 *
 * `pending` is true for every state other than the finished ones that
 * `assertNoUnfinishedBackupHandoff` accepts (`verified`, `failed`,
 * `interrupted`), so `requested`, `maintenance` and `executing` are pending.
 * `digest` covers the record's exact bytes.
 */
export interface RestoreHandoffObservation { readonly pending: boolean; readonly digest: string }
const ABSENT: RestoreHandoffObservation = Object.freeze({ pending: false, digest: "absent" });
/** The entry itself (never followed), or null only when it does not exist. */
function entry(path: string): Stats | null {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export function observeRestoreHandoff(database: string): RestoreHandoffObservation {
  const directory = `${database}.backup-operations`, file = join(directory, "handoff.json");
  const parent = entry(directory);
  if (!parent) return ABSENT;
  // A link (dangling or not) or any other entry in place of the directory is not absence.
  if (!parent.isDirectory()) throw new Error("Unsafe restore handoff directory; preserve it for inspection.");
  if (!entry(file)) return ABSENT;
  // No-follow, owner, mode, single link, ancestors and the record bound, checked before and after the read.
  const bytes = readPrivateBoundedFile(file, BACKUP_RECORD_LIMIT);
  const record = parseBackupRecord(parseBoundedJsonBytes(bytes), restoreHandoffSchema);
  return { pending: !FINISHED_RESTORE_HANDOFF_STATES.has(record.state), digest: createHash("sha256").update(bytes).digest("hex") };
}

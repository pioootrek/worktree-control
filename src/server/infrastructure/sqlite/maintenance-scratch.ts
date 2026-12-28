import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { syncDirectory } from "../../private-storage";
import { claimBoundSnapshot, type BoundBackup } from "./backup-binding";
import { backupCheckUnfinished, boundedNames, copyVerifiedFile, directory, ensureFreeSpace, regularFile } from "./backup-validation";
import { hash } from "./security-fence-record";

/**
 * The disposable database of one maintenance rehearsal (see
 * `maintenance-rehearsal.ts`): a private copy of the run's bound backup, the
 * only database besides the witnessed live one that the fence arms for a
 * schema transaction. No caller names a path or passes a connection in: the
 * file is created here from a {@link BoundBackup}, opened here, closed and
 * deleted here. Both ownership locks are held throughout.
 */

/** The private directory of the copy, beside the database and so on its volume, outside `.security` and `.upgrade`. */
export const rehearsalRoot = (database: string) => `${database}.rehearsal`;
/** The copy and SQLite's own files beside it. */
export const REHEARSAL_FILES: readonly string[] = Object.freeze(["state.sqlite3", "state.sqlite3-wal", "state.sqlite3-shm", "state.sqlite3-journal"]);
/**
 * The proof that a rehearsal of this database made the directory: written
 * durably before the copy and removed after it. Without it nothing is ever
 * deleted, because a directory of this name may be the operator's own.
 */
export const REHEARSAL_MARKER = "rehearsal.json";
/** The exact bytes of the marker, bound to the canonical paths of the database and of the directory. */
export const rehearsalMarker = (database: string) =>
  JSON.stringify({ format: 1, purpose: "maintenance-rehearsal", binding: hash(["worktree-control/maintenance-rehearsal/v1", database, rehearsalRoot(database)]) });

/**
 * Why a rehearsal stopped, as a bounded category with fixed guidance: no
 * path, stored value or library message.
 */
const GUIDANCE = {
  transaction: "The checks, schema steps, data acts or commit were refused or failed on the private copy. The same run could have fenced the database. Trying again without a change can fail the same way.",
  validation: "The private copy committed, but then failed its durability or database validation. The same run could have fenced the database. Trying again without a change can fail the same way.",
  capacity: "There is not enough free space on the volume that holds the database, for the private copy or for what the run itself needs. Free some space, then try again.",
  io: "The host could not copy, open or read the private copy: a file, disk, memory or permission fault, not a verdict about the database. Check the volume that holds the database, then try again.",
  storage: "The private directory beside the database whose name ends in .rehearsal is not private to this user, holds something unexpected or carries no proof that a rehearsal of this database made it. Nothing in it was removed. Inspect it and move it away, then try again.",
  cleanup: "The removal of the private copy was not confirmed. The directory beside the database whose name ends in .rehearsal may remain, and may hold the same secrets as a backup. Try again: the next attempt removes what it can prove is its own. If it refuses the directory, inspect what is in it before you move or remove anything.",
} as const;
export type RehearsalCategory = keyof typeof GUIDANCE;
export const rehearsalGuidance = (category: RehearsalCategory): string => GUIDANCE[category];
/** What an operator is told about a rehearsal that stopped: bounded categories, fixed text and the backup's generated name. */
export interface RehearsalReport {
  readonly category: RehearsalCategory;
  readonly guidance: string;
  /** Whether the private copy may still be there. */
  readonly scratchRemains: boolean;
  /** The name of the kept backup, only in the form the composition generates; otherwise null. */
  readonly backup: string | null;
}

/** A rehearsal that stopped; `cause` is the first failure and stays internal. */
export class RehearsalError extends Error {
  /** `scratchRemains`: whether the private copy may still be there. */
  constructor(readonly category: RehearsalCategory, cause: unknown, readonly scratchRemains = category === "cleanup") {
    super(`The maintenance rehearsal stopped (${category}).`, { cause });
    this.name = "RehearsalError";
  }
}

const NO_SPACE = /^(ENOSPC|EDQUOT|SQLITE_FULL|SQLITE_IOERR_SHMSIZE)$/;
/** The category of a failure the host caused, whatever stage it struck; null for any other. */
function hostCategory(error: unknown): "capacity" | "io" | null {
  let host = false;
  for (let current = error, depth = 0; depth < 8 && typeof current === "object" && current !== null; current = (current as { cause?: unknown }).cause, depth++) {
    if (NO_SPACE.test(String((current as { code?: unknown }).code))) return "capacity";
    host ||= backupCheckUnfinished(current);
  }
  return host ? "io" : null;
}
const asRehearsalError = (error: unknown, category: RehearsalCategory) => error instanceof RehearsalError ? error : new RehearsalError(hostCategory(error) ?? category, error);
/** Runs one stage; a failure that is not the host's gets the stage's category. */
export function rehearsalStage<T>(category: RehearsalCategory, run: () => T): T {
  try { return run(); } catch (error) { throw asRehearsalError(error, category); }
}

/** Connections opened by {@link withScratchDatabase} whose one transaction was not armed yet. */
const unarmed = new WeakSet<Database.Database>();
/** True once, for a connection {@link withScratchDatabase} opened and still holds; false for any other. */
export function claimScratchDatabase(database: Database.Database): boolean { return unarmed.delete(database); }

/** Marks the new directory as this database's rehearsal, durably, before anything else is put in it. */
function markScratch(live: string, root: string): void {
  const fd = openSync(join(root, REHEARSAL_MARKER), "wx", 0o600);
  try { writeFileSync(fd, rehearsalMarker(live)); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(root);
}
function readMarker(path: string): string {
  const fd = regularFile(path, true);
  try {
    if (fstatSync(fd).size > 512) throw new Error("Unexpected rehearsal marker.");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}
/**
 * Removes the directory with a private copy, this run's or one a crash left.
 * Everything is checked before the first entry is removed: only the names of
 * {@link REHEARSAL_FILES} and the marker, each a regular private file of this
 * user without aliases, and the exact marker of this database. Anything else
 * is refused with everything left in place; no link is followed. An empty
 * directory, or one holding only a marker whose write was cut short, is what a
 * crash before the copy leaves, and holds nothing to lose. The marker goes
 * last, after the removal of the copy is durable.
 */
function removeScratch(live: string): void {
  const root = rehearsalRoot(live), marker = join(root, REHEARSAL_MARKER);
  if (!lstatSync(root, { throwIfNoEntry: false })) return;
  directory(root, true);
  const names = boundedNames(root, REHEARSAL_FILES.length + 1), files = names.filter(name => name !== REHEARSAL_MARKER);
  for (const name of files) {
    if (!REHEARSAL_FILES.includes(name)) throw new Error("Unexpected entry in the rehearsal directory.");
    closeSync(regularFile(join(root, name), true));
  }
  const marked = files.length < names.length, expected = rehearsalMarker(live), found = marked ? readMarker(marker) : "";
  if (files.length > 0 ? found !== expected : !expected.startsWith(found)) throw new Error("The rehearsal directory is not marked as this database's.");
  for (const name of files) unlinkSync(join(root, name));
  if (files.length > 0) syncDirectory(root);
  if (marked) unlinkSync(marker);
  rmdirSync(root);
  syncDirectory(dirname(root));
}

/**
 * Copies the bound backup's database (never its attachments) into a new
 * private file, checked against the manifest the binding accepted, opens it
 * and runs `rehearse`. Whatever happens, the connection is then closed and the copy
 * removed; a copy that could not be removed fails the rehearsal. The backup is
 * only read, and can be used for one rehearsal.
 */
export function withScratchDatabase<T>(live: string, backup: BoundBackup, rehearse: (database: Database.Database) => T): T {
  const root = rehearsalRoot(live), file = join(root, REHEARSAL_FILES[0]!);
  const snapshot = rehearsalStage("io", () => claimBoundSnapshot(backup));
  rehearsalStage("storage", () => removeScratch(live));
  rehearsalStage("io", () => ensureFreeSpace(dirname(root), snapshot.database.size, "the maintenance rehearsal"));
  rehearsalStage("storage", () => mkdirSync(root, { mode: 0o700 }));
  let database: Database.Database | undefined, result!: T, failure: RehearsalError | undefined;
  try {
    rehearsalStage("storage", () => { directory(root, true); markScratch(live, root); });
    const opened = database = rehearsalStage("io", () => {
      copyVerifiedFile(snapshot.file, file, snapshot.database);
      const copy = lstatSync(file), source = lstatSync(live);
      for (const other of [{ device: source.dev, inode: source.ino }, snapshot.identity]) {
        if (copy.dev === other.device && copy.ino === other.inode) throw new Error("The rehearsal copy is not a file of its own.");
      }
      return new Database(file, { fileMustExist: true });
    });
    unarmed.add(opened);
    result = rehearse(opened);
  } catch (error) { failure = asRehearsalError(error, "io"); }
  try {
    if (database) unarmed.delete(database);
    try { database?.close(); } finally { removeScratch(live); }
  } catch (error) { throw failure ? new RehearsalError(failure.category, failure.cause, true) : new RehearsalError("cleanup", error); }
  if (failure) throw failure;
  return result;
}

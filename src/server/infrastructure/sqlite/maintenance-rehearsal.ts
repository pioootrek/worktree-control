import { lstatSync } from "node:fs";
import { basename, dirname } from "node:path";
import type Database from "better-sqlite3";
import type { BoundBackup } from "./backup-binding";
import { ensureFreeSpace } from "./backup-validation";
import { assertDurability, configureDurability, validateDatabase } from "./database-validation";
import { RehearsalError, rehearsalGuidance, rehearsalStage, withScratchDatabase, type RehearsalCategory } from "./maintenance-scratch";
import { SecurityFence } from "./security-fence";

/** What the live run writes beside the database, as the copy's run left it: its WAL and index, and the growth of the database file. */
function liveNeed(live: string, copy: Database.Database): number {
  const bytes = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
  const pages = Number(copy.pragma("page_count", { simple: true })) * Number(copy.pragma("page_size", { simple: true }));
  return bytes(`${copy.name}-wal`) + bytes(`${copy.name}-shm`) + Math.max(0, pages - bytes(live));
}

/**
 * Runs a maintenance run's one schema transaction on a disposable copy of its
 * bound backup, before the run publishes its pending witness, so that a
 * failure the database itself causes costs nothing: a failure after the
 * witness is recovered only by a quarantine, which revokes every credential.
 *
 * `transaction` is the live run's own (`initializeSchema` with its checks and
 * acts). It runs here with the live run's durability settings, epoch rules,
 * commit and validation. The database, its witness and the backup are only
 * read. Afterwards the volume must have room for what the copy's run wrote.
 *
 * Success is no guarantee: the live run has its own clock, receipts and epoch,
 * and space or I/O can still fail it. Every failure is a `RehearsalError`.
 */
export function rehearseMaintenance(live: string, backup: BoundBackup, target: number, transaction: (database: Database.Database) => void): void {
  const need = withScratchDatabase(live, backup, database => {
    rehearsalStage("transaction", () => {
      configureDurability(database);
      SecurityFence.registerRehearsalObserver(database, target);
      SecurityFence.maintenanceTransaction(database, () => transaction(database));
    });
    rehearsalStage("validation", () => { assertDurability(database); validateDatabase(database, target); });
    return rehearsalStage("io", () => liveNeed(live, database));
  });
  // The copy is gone, so the space it took is free again.
  rehearsalStage("io", () => ensureFreeSpace(dirname(live), need, "the maintenance transaction"));
}

/** What an operator is told about a rehearsal that stopped: bounded categories, fixed text and the backup's generated name. */
export interface RehearsalReport {
  readonly category: RehearsalCategory;
  readonly guidance: string;
  /** Whether the private copy may still be there. */
  readonly scratchRemains: boolean;
  /** The name of the kept backup, only in the form the composition generates; otherwise null. */
  readonly backup: string | null;
}
const GENERATED_BACKUP = /^pre-(?:upgrade|establishment)-v\d{1,4}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export function rehearsalReport(error: unknown, backup: BoundBackup): RehearsalReport {
  const { category, scratchRemains } = error instanceof RehearsalError ? error : new RehearsalError("io", error);
  const name = basename(backup.root);
  return { category, guidance: rehearsalGuidance(category), scratchRemains, backup: GENERATED_BACKUP.test(name) ? name : null };
}

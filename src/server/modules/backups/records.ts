import { lstatSync } from "node:fs";
import { z } from "zod";
import { BACKUP_RECORD_LIMIT, parseBackupRecord, readBoundedJson, recordHash } from "@/server/infrastructure/sqlite";
import { durableJson, syncDirectory } from "@/server/private-storage";
import { dirname } from "node:path";

export { recordHash };
/** Server-owned durable records, never hydrated from the restored database. */
export function readRecord<T>(path: string, schema: z.ZodType<T>): T | null {
  try { lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  const payload = parseBackupRecord(readBoundedJson(path, BACKUP_RECORD_LIMIT, true), schema);
  // Repair the publication boundary before accepting/replaying a visible record.
  syncDirectory(dirname(path));
  return payload;
}
export function writeRecord(path: string, payload: unknown): void {
  const record = { payload, sha256: recordHash(payload) };
  if (Buffer.byteLength(JSON.stringify(record)) > BACKUP_RECORD_LIMIT) throw new Error("Backup operation record exceeds its size limit.");
  durableJson(path, record);
}

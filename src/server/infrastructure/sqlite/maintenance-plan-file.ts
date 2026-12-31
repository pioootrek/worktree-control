import { lstatSync, opendirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { parseStrictProviderJson } from "../../modules/authentication";
import { durableJson, privateDirectory, readPrivateBoundedFile, syncDirectory, validateSensitivePath } from "../../private-storage";
import { UPGRADE_PLAN_LIMITS } from "./upgrade-contract";

/**
 * The plan file of an explicit offline maintenance command: `plan.json`, alone
 * in a private directory of its own beside the database. The upgrade
 * (`upgrade-plan.ts`) and the project ID repair (`project-id-repair-plan.ts`)
 * each keep one, in separate directories. This module owns the file's safety
 * only; what a plan contains, its hash and the refusals are the caller's.
 */
const PLAN_FILE = "plan.json";
export const maintenancePlanPath = (root: string) => join(root, PLAN_FILE);
const TEMPORARY = /^\.journal-[0-9a-f-]{36}$/;
const envelopeSchema = z.object({ payload: z.unknown(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }).strict();

/** A regular private file of this user, without aliases; never followed or repaired. */
export function assertPrivatePlanEntry(path: string, unsafe: () => never): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o077)) unsafe();
}

/**
 * Replaces the plan of `root` durably with `envelope`. Leftover temporaries of
 * an interrupted write are reaped (a bounded batch per call, as the witness
 * publication does: the sole database owner writes synchronously, so none can
 * belong to a concurrent write). Any other entry, a link or an entry that is
 * not private calls `unsafe`; a failure of the write itself is thrown as it is.
 */
export function replaceMaintenancePlan(root: string, envelope: { payload: unknown; sha256: string }, unsafe: () => never): void {
  const path = maintenancePlanPath(root);
  try {
    validateSensitivePath(path, [], true);
    privateDirectory(root);
    validateSensitivePath(path, [], true);
  } catch { unsafe(); }
  const directory = opendirSync(root);
  let removed = false;
  try {
    for (let count = 0; ; count++) {
      const entry = directory.readSync();
      if (!entry) break;
      if (count >= UPGRADE_PLAN_LIMITS.temporaries || (entry.name !== PLAN_FILE && !TEMPORARY.test(entry.name))) unsafe();
      const target = join(root, entry.name);
      assertPrivatePlanEntry(target, unsafe);
      if (entry.name !== PLAN_FILE) { unlinkSync(target); removed = true; }
    }
  } finally { try { directory.closeSync(); } finally { if (removed) syncDirectory(root); } }
  durableJson(path, envelope);
}

/**
 * Reads the plan's envelope: private, bounded, strictly parsed (valid UTF-8,
 * no duplicate keys), never through a link. The payload and its hash are not
 * verified here; `bytes` are the file's own, for a caller that compares them.
 */
export function readMaintenancePlan(root: string, refuse: { missing: () => never; invalid: () => never }): { bytes: Buffer; payload: unknown; sha256: string } {
  const path = maintenancePlanPath(root);
  try { lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse.invalid();
    return refuse.missing();
  }
  let bytes: Buffer, value: unknown;
  try {
    bytes = readPrivateBoundedFile(path, UPGRADE_PLAN_LIMITS.bytes);
    value = parseStrictProviderJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), { maxDepth: UPGRADE_PLAN_LIMITS.depth, maxFields: UPGRADE_PLAN_LIMITS.bytes });
  } catch { return refuse.invalid(); }
  const envelope = envelopeSchema.safeParse(value);
  if (!envelope.success) return refuse.invalid();
  return { bytes, payload: envelope.data.payload, sha256: envelope.data.sha256 };
}

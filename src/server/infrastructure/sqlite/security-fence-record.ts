import { createHash } from "node:crypto";
import { z } from "zod";

export const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const policySchema = z.object({ mode: z.enum(["legacy", "token", "open", "better-auth"]), generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict();
export const ownerSchema = z.string().min(1).max(160).nullable();
export const recordV1 = z.object({ format: z.literal(1), binding: hex, installation: hex, epoch: hex,
  state: z.enum(["pending", "confirmed"]), file:z.object({device:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),inode:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)}).strict(), policy: policySchema, owner: ownerSchema,
  restore: z.uuid().nullable(), receipt: z.uuid().nullable(), recoveredAt: z.iso.datetime().nullable(),
}).strict();
/** What the explicit offline upgrade (`upgrade-maintenance.ts`) applied: its run
 * receipt, the hash of the executed plan and when the run started. */
export const upgradeSchema = z.object({ receipt: z.uuid(), plan: hex, at: z.iso.datetime() }).strict();
/**
 * Format 2 is format 1 plus a required upgrade receipt, added last. Format 1 is
 * unchanged byte for byte: every record without an upgrade is still written and
 * hashed as format 1, so existing witnesses decode, verify and compare as before.
 * A binary that knows only format 1 refuses a format-2 record at `format`, as
 * recovery required; it never reads it as format 1 without the upgrade.
 * `receipt` and `recoveredAt` keep their meaning (the last establish/resume) in
 * both formats; an upgrade never writes them.
 *
 * A format-2 record once written is read, verified and carried forward by
 * ordinary fenced writes. Only the explicit upgrade starts or finishes one
 * (SecurityFence.beginUpgrade, registerUpgradeObserver and upgradeReceipt).
 */
const recordV2 = recordV1.extend({ format: z.literal(2), upgrade: upgradeSchema }).strict();
export const recordSchema = z.discriminatedUnion("format", [recordV1, recordV2]);
export type FenceRecord = z.infer<typeof recordSchema>;
export const envelope = z.object({ payload: recordSchema, sha256: hex }).strict();
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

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
/** The historical envelope: format 1 and 2 only. Every reader of a confirmed checkpoint uses it. */
export const envelope = z.object({ payload: recordSchema, sha256: hex }).strict();
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/**
 * Format 3 spans one ordinary outer transaction only. `announced` is published
 * before its first fenced effect, `prepared` immediately before its COMMIT.
 * The base is the confirmed format 1 or 2 checkpoint, with its receipts.
 * Confirmation returns to format 1 or 2 ({@link confirmedFromPrepared}).
 */
export const announcementSchema = z.object({
  format: z.literal(3),
  purpose: z.literal("ordinary"),
  state: z.literal("announced"),
  base: recordSchema,
  nextEpoch: hex,
  nonce: hex,
}).strict();
export const preparationSchema = announcementSchema.extend({
  state: z.literal("prepared"),
  policy: policySchema,
  owner: ownerSchema,
  digest: hex,
}).strict();
export const ordinarySchema = z.discriminatedUnion("state", [announcementSchema, preparationSchema]);
/** Every witness payload a strict reader of this build recognises. */
export const witnessPayloadSchema = z.union([recordSchema, ordinarySchema]);
export const witnessEnvelope = z.object({ payload: witnessPayloadSchema, sha256: hex }).strict();
export type OrdinaryAnnouncement = z.infer<typeof announcementSchema>;
export type OrdinaryPreparation = z.infer<typeof preparationSchema>;
export type WitnessPayload = z.infer<typeof witnessPayloadSchema>;

/** Domain of the prepared tuple digest; the array order is fixed. */
export const ORDINARY_DIGEST_DOMAIN = "worktree-control/security-fence/ordinary/v3";
/**
 * The digest of the prepared continuity tuple: E0's confirmed record (with its
 * receipt chain), E1, the nonce and the final policy and owner. It is not a hash
 * of the database, and neither it nor the envelope checksum authenticates the UID.
 */
export function preparedDigest(record: Pick<OrdinaryPreparation, "base" | "nextEpoch" | "nonce" | "policy" | "owner">): string {
  const { base, nextEpoch, nonce, policy, owner } = record;
  return hash([ORDINARY_DIGEST_DOMAIN, base, nextEpoch, nonce, policy, owner]);
}
/**
 * The confirmed record of a committed prepared E1: the base with E1 and the
 * final policy and owner, in the base's own format and field order. The live
 * owner and startup recovery publish exactly this record.
 */
export function confirmedFromPrepared(prepared: OrdinaryPreparation): FenceRecord {
  return recordSchema.parse({ ...prepared.base, epoch: prepared.nextEpoch, state: "confirmed", policy: prepared.policy, owner: prepared.owner });
}

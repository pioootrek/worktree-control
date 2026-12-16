import { z } from "zod";
import { parseStrictProviderJson } from "../../modules/authentication";
import { hash, hex, policySchema, recordSchema, type FenceRecord } from "./security-fence-record";

// Format 3 only spans an ordinary transaction. Confirmation returns to the
// existing format 1/2 checkpoint, preserving maintenance and upgrade receipts.
// A confirmed checkpoint never nests another transaction.
const announcement = z.object({
  format: z.literal(3),
  purpose: z.literal("ordinary"),
  state: z.literal("announced"),
  base: recordSchema,
  nextEpoch: hex,
  nonce: hex,
}).strict();

const preparation = announcement.extend({
  state: z.literal("prepared"),
  policy: policySchema,
  owner: z.string().min(1).max(160).nullable(),
  digest: hex,
}).strict();

const witness = z.object({
  payload: z.union([recordSchema, z.discriminatedUnion("state", [announcement, preparation])]),
  sha256: hex,
}).strict();

type Prepared = z.infer<typeof preparation>;
type Observation = Pick<FenceRecord, "binding" | "file" | "installation" | "epoch" | "policy" | "owner" | "restore">;

type Refusal =
  | "missing" | "oversized" | "malformed" | "checksum" | "pending" | "unconfirmed_base"
  | "reused_epoch" | "unprepared" | "old_epoch" | "digest"
  | "binding" | "file" | "installation" | "restore" | "epoch" | "policy" | "owner";

export type FenceClassification =
  | { kind: "refused"; reason: Refusal }
  | { kind: "current" }
  | { kind: "prepared_candidate" };

function refuse(reason: Refusal): FenceClassification {
  return { kind: "refused", reason };
}

// Fixed order, including E0 and its receipt chain. The outer envelope checksum
// and this tuple digest serve different purposes. Neither authenticates the UID.
function preparedDigest(record: Prepared): string {
  const { base, nextEpoch, nonce, policy, owner } = record;
  return hash(["worktree-control/security-fence/ordinary/v3", base, nextEpoch, nonce, policy, owner]);
}

/**
 * Pure comparison of a protected witness with independently observed facts.
 * S1-1 has no startup caller. A candidate still requires ownership, private
 * storage, image, durability and maintenance/restore checks and revalidation
 * before any publication. Never use this result as permission to open.
 */
export function classifyFenceWitness(bytes: Uint8Array | null, observed: Observation): FenceClassification {
  if (bytes === null) return refuse("missing");
  if (bytes.byteLength > 4096) return refuse("oversized");

  let parsed: z.infer<typeof witness>;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parsed = witness.parse(parseStrictProviderJson(json, { maxDepth: 8, maxFields: 64 }));
  } catch {
    return refuse("malformed");
  }
  const { payload } = parsed;
  if (hash(payload) !== parsed.sha256) return refuse("checksum");
  const base = payload.format === 3 ? payload.base : payload;
  if (base.state !== "confirmed") return refuse(payload.format === 3 ? "unconfirmed_base" : "pending");
  if (base.binding !== observed.binding) return refuse("binding");
  if (base.file.device !== observed.file.device || base.file.inode !== observed.file.inode) return refuse("file");
  if (base.installation !== observed.installation) return refuse("installation");
  if (base.restore !== observed.restore) return refuse("restore");

  if (payload.format === 3) {
    if (payload.nextEpoch === base.epoch) return refuse("reused_epoch");
    if (payload.state === "announced") return refuse("unprepared");
    if (preparedDigest(payload) !== payload.digest) return refuse("digest");
    if (observed.epoch === base.epoch) return refuse("old_epoch");
    if (observed.epoch !== payload.nextEpoch) return refuse("epoch");
  } else if (observed.epoch !== base.epoch) {
    return refuse("epoch");
  }

  if (payload.policy.mode !== observed.policy.mode || payload.policy.generation !== observed.policy.generation) {
    return refuse("policy");
  }
  if (payload.owner !== observed.owner) return refuse("owner");
  return payload.format === 3 ? { kind: "prepared_candidate" } : { kind: "current" };
}

import { isClaimId } from "@/shared/contracts/claims";
import { registrationId as contractRegistrationId } from "@/shared/contracts/operations";
import type { ResourceRef } from "./requirements";

/**
 * Resource references of the claim operations (D3-4a, lead decisions L1 and
 * amendment 1).
 *
 * - `project_claim`: the claim slot of one managed registration. Its ID is
 *   the registration ID.
 * - `claim`: one claim instance of one registration. Its ID encodes the pair
 *   `[registrationId, claimId]` as compact JSON, the form
 *   {@link claimInstanceRef} produces and nothing else, so the resolver looks
 *   the instance up by both IDs: the live claim with that claim ID of that
 *   registration. A claim ID of another registration, a sibling under the
 *   same parent project included, is therefore not found in every decision
 *   phase (admission, the recheck before the effect, release and replay),
 *   before any effect and without any operation-specific check.
 */

/** Longest encoded `claim` reference ID: a registration ID of 160 code units, a claim UUID and the JSON punctuation. */
export const CLAIM_REF_MAX_LENGTH = 256;

const isRegistrationId = (value: unknown): value is string => {
  try { contractRegistrationId(value); return true; } catch { return false; }
};

/** The slot reference of a registration. Throws `TypeError` for an ID outside the contract's grammar. */
export function claimSlotRef(registrationId: string): ResourceRef {
  if (!isRegistrationId(registrationId)) throw new TypeError("Invalid claim slot reference.");
  return Object.freeze({ kind: "project_claim" as const, id: registrationId });
}

/** The instance reference of one claim of one registration. Throws `TypeError` for an ID outside either grammar. */
export function claimInstanceRef(registrationId: string, claimId: string): ResourceRef {
  if (!isRegistrationId(registrationId) || !isClaimId(claimId)) throw new TypeError("Invalid claim reference.");
  return Object.freeze({ kind: "claim" as const, id: JSON.stringify([registrationId, claimId]) });
}

/**
 * The pair a `claim` reference ID encodes, or `null` when it is not exactly
 * what {@link claimInstanceRef} produces: too long, not JSON, not an array of
 * two strings, either ID invalid, or any other spelling of the same pair
 * (whitespace, escapes). Never throws.
 */
export function claimInstanceAddress(encoded: unknown): Readonly<{ registrationId: string; claimId: string }> | null {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > CLAIM_REF_MAX_LENGTH) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(encoded); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 2) return null;
  const [registrationId, claimId] = parsed as unknown[];
  if (!isRegistrationId(registrationId) || !isClaimId(claimId)) return null;
  if (JSON.stringify([registrationId, claimId]) !== encoded) return null;
  return Object.freeze({ registrationId, claimId });
}

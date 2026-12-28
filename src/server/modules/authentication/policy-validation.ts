import { z } from "zod";
import { authenticationModes } from "@/shared/contracts/authentication-modes";
import type { AuthenticationPolicy } from "./contracts";

const policySchema = z.object({
  mode: z.enum(authenticationModes),
  generation: z.number().int().nonnegative(),
  token: z.object({
    id: z.uuid(),
    prefix: z.string(),
    verifierHash: z.string().regex(/^[0-9a-f]{64}$/),
    createdAt: z.iso.datetime(),
  }).strict().refine(token => token.prefix === `wsi_${token.id}`).nullable(),
  requiresTokenGeneration: z.literal(true).optional(),
}).strict().refine(policy => policy.requiresTokenGeneration === undefined || (policy.mode === "token" && policy.token === null));

/** A malformed stored policy is never repaired or downgraded during authentication. */
export function validateAuthenticationPolicy(value: unknown): AuthenticationPolicy {
  const parsed = policySchema.safeParse(value);
  if (!parsed.success) throw new Error("Stored authentication policy is invalid.");
  return parsed.data;
}

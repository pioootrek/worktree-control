import type Database from "better-sqlite3";
import { z } from "zod";
import { schemaTarget } from "./migration-registry";
import { AUTHENTICATION_CONVERSION_TARGET, readStoredPolicy, readStrictStoredPolicy, type HistoricalAuthenticationPolicy } from "./authentication-policy-record";
import { writeAuthenticationPolicy } from "./authentication-queries";
import {
  canonicalJson, FindingList, UpgradeError,
  type UpgradeAct, type UpgradeActContext, type UpgradeActDomain, type UpgradeActKind, type UpgradeProposalContext,
} from "./upgrade-contract";

/**
 * The authentication act of the explicit offline upgrade (from target 63 on,
 * not registered anywhere outside the upgrade): the one way out of the retired
 * `legacy` mode, and only to `token`.
 *
 * The operator confirms it with the decision `{"convertLegacyTo":"token"}`.
 * The proposal reads the stored policy strictly, at the source and again
 * inside the schema transaction (no step from 50 on writes it):
 * - `legacy` with the decision: one act, `convert_legacy_authentication`. It
 *   stores mode `token` without a token, the next generation and
 *   `requiresTokenGeneration`, so nothing starts or issues a token by itself
 *   until the operator runs `auth token generate`. A token stored but unused in
 *   legacy mode is cleared, never activated;
 * - `legacy` without the decision: `upgrade_legacy_confirmation_required`;
 * - any other mode: no act, and the mode, token and generation stay exactly as
 *   they are. The decision is then refused, as `upgrade_decisions_invalid`;
 * - a malformed policy, or a legacy one whose generation cannot advance twice
 *   (once here, once for the new token): `upgrade_authentication_malformed`.
 * Every refusal comes before any plan is written and, through the whole-plan
 * validation, before the backup and the witness. The plan, its review and its
 * lines name the mode, the generation and whether a token is stored, never
 * its ID, prefix or verifier.
 */

function gate(): void {
  try { schemaTarget(AUTHENTICATION_CONVERSION_TARGET); } catch { throw new UpgradeError("upgrade_unsupported", "none"); }
}

const DECISION = "convertLegacyTo";
const decisionsSchema = z.object({ [DECISION]: z.literal("token").optional() }).strict();
export type AuthenticationDecisions = { convertLegacyTo?: "token" };
/** Shape only: the one decision, exactly `"token"`, or none. Whether the database needs it is the proposal's. */
export function normaliseAuthenticationDecisions(input: Record<string, unknown>): AuthenticationDecisions {
  gate();
  const refused = new FindingList();
  for (const [key, value] of Object.entries(input ?? {})) {
    if (key !== DECISION) refused.add("decisions", key, "not an authentication decision");
    else if (value !== "token") refused.add("decisions", key, "a legacy installation is converted only to \"token\"");
  }
  refused.raise("upgrade_decisions_invalid");
  return Object.hasOwn(input ?? {}, DECISION) ? { convertLegacyTo: "token" } : {};
}

export const CONVERT_LEGACY_AUTHENTICATION = "convert_legacy_authentication";
/** The highest legacy generation the conversion accepts: it and the new token advance the generation once each. */
export const LEGACY_GENERATION_LIMIT = Number.MAX_SAFE_INTEGER - 2;
const generation = z.number().int().min(0).max(LEGACY_GENERATION_LIMIT);
const convertPayload = z.object({ from: z.literal("legacy"), to: z.literal("token"), generation, clearsToken: z.boolean() }).strict();
export type ConvertLegacyPayload = z.infer<typeof convertPayload>;
const reviewSchema = z.discriminatedUnion("policy", [
  /** The stored generation before the act, and whether a dormant token is cleared. */
  z.object({ policy: z.literal("convert"), generation, clearsToken: z.boolean() }).strict(),
  z.object({ policy: z.literal("keep"), mode: z.enum(["open", "token", "better-auth"]), tokenStored: z.boolean() }).strict(),
]);
export type AuthenticationReview = z.infer<typeof reviewSchema>;

function strictPolicy(database: Database.Database): HistoricalAuthenticationPolicy {
  try { return readStrictStoredPolicy(database); } catch {
    const malformed = new FindingList();
    malformed.add("controller_settings", "authentication", "the stored authentication policy is malformed");
    malformed.raise("upgrade_authentication_malformed");
    throw new Error("unreachable");
  }
}

/** The single proposal pass; see the module comment. */
export function proposeAuthentication(database: Database.Database, context: UpgradeProposalContext, decisions: AuthenticationDecisions,
  _prior: readonly UpgradeAct[] | null, _fresh: boolean): { acts: UpgradeAct[]; review: AuthenticationReview } {
  gate();
  void context; void _prior; void _fresh;
  const policy = strictPolicy(database), refused = new FindingList();
  if (policy.mode !== "legacy") {
    if (decisions.convertLegacyTo !== undefined) refused.add("decisions", DECISION, `the stored authentication mode is ${policy.mode}, not legacy; remove this decision`);
    refused.raise("upgrade_decisions_invalid");
    return { acts: [], review: { policy: "keep", mode: policy.mode, tokenStored: policy.token !== null } };
  }
  if (policy.generation > LEGACY_GENERATION_LIMIT) refused.add("controller_settings", "authentication", "the authentication generation cannot advance for the conversion and the new token");
  refused.raise("upgrade_authentication_malformed");
  if (decisions.convertLegacyTo !== "token") refused.add("decisions", DECISION, "missing: the stored authentication mode is legacy; supply {\"convertLegacyTo\":\"token\"}");
  refused.raise("upgrade_legacy_confirmation_required");
  const facts = { generation: policy.generation, clearsToken: policy.token !== null };
  return { acts: [{ kind: CONVERT_LEGACY_AUTHENTICATION, payload: { from: "legacy", to: "token", ...facts } }], review: { policy: "convert", ...facts } };
}

/** Re-checks the policy the plan bound, then writes the converted one with the store's own writer. */
function executeConvert(database: Database.Database, payload: ConvertLegacyPayload, context: UpgradeActContext): void {
  gate();
  const failed = (): never => { throw new Error(`Upgrade act ${CONVERT_LEGACY_AUTHENTICATION} found the database other than its plan requires.`); };
  const before = strictPolicy(database);
  if (before.mode !== "legacy" || before.generation !== payload.generation || (before.token !== null) !== payload.clearsToken) failed();
  const converted = { mode: "token", token: null, generation: payload.generation + 1, requiresTokenGeneration: true } as const;
  writeAuthenticationPolicy(database, converted, "authentication.legacy_converted", "local-cli", context.at);
  if (canonicalJson(readStoredPolicy(database)) !== canonicalJson(converted)) failed();
}

const kinds: ReadonlyArray<UpgradeActKind> = Object.freeze([
  { kind: CONVERT_LEGACY_AUTHENTICATION, payload: convertPayload, execute: (database, payload, context) => executeConvert(database, payload as ConvertLegacyPayload, context) },
] as UpgradeActKind[]);

/** What the operator must do after the conversion, before anything starts. */
export const GENERATE_TOKEN_AFTER_CONVERSION = "Before the first start, generate a new installation token offline with worktree-control auth token generate. "
  + "Until then the controller refuses to start, and neither a start nor a service installation issues a token.";
/** The operator's lines for the act or the kept policy. */
export function describeAuthentication(_acts: readonly UpgradeAct[], review: AuthenticationReview): string[] {
  if (review.policy === "keep") {
    return [`Kept unchanged: the authentication mode ${review.mode} and ${review.tokenStored ? "the installation token" : "the absence of an installation token"}.`];
  }
  return [
    "Convert the retired authentication mode legacy to token, as you confirmed: from then on every client except the local operator needs the installation token.",
    review.clearsToken
      ? "The installation token stored but unused in legacy mode is cleared. It never becomes valid."
      : "No installation token is stored, and this plan issues none.",
    GENERATE_TOKEN_AFTER_CONVERSION,
  ];
}

/** The authentication domain of the upgrade: from target 63 on, after the account domain. */
export const AUTHENTICATION_ACT_DOMAIN: UpgradeActDomain<AuthenticationDecisions, AuthenticationReview> = Object.freeze({
  name: "authentication",
  minimumTarget: AUTHENTICATION_CONVERSION_TARGET,
  decisionKeys: Object.freeze([DECISION]),
  decisions: decisionsSchema as unknown as z.ZodType<AuthenticationDecisions>,
  review: reviewSchema as unknown as z.ZodType<AuthenticationReview>,
  kinds,
  normalise: normaliseAuthenticationDecisions,
  propose: proposeAuthentication,
  describe: describeAuthentication,
});

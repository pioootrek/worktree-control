import type Database from "better-sqlite3";
import { z } from "zod";
import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/shared/contracts/operator-provenance";
import { schemaTarget } from "./migration-registry";
import { OPERATOR_PRINCIPAL_INSERT, OPERATOR_PRINCIPAL_VERSION, operatorCollision } from "./operator-principal-migration";
import {
  escapeDisplay, FindingList, OPERATOR_COLLISION_NEXT_STEP, UpgradeError, type UpgradeAct, type UpgradeActDomain, type UpgradeActKind, type UpgradeFindings,
  type UpgradeProposalContext, type UpgradeState,
} from "./upgrade-contract";

/**
 * The operator act of the explicit offline upgrade (from target 56 on, not
 * registered anywhere outside the upgrade): the explicit initialization of
 * the reserved operator author on an existing database. A fresh installation
 * writes the same row in step 56 itself; no ordinary opening writes it.
 *
 * The domain takes no decision. Its proposal reads the reserved ID:
 * - no row: one act, `create_operator_principal`, which inserts the row
 *   (`operator`, kind `operator`, active) inside the upgrade's fenced schema
 *   transaction, after every mapping and authority act;
 * - the reserved author itself (a database already at 56 whose marker a
 *   quarantine or establishment set to pending): no act, the row stays;
 * - any other principal with the reserved ID: `upgrade_operator_collision`,
 *   naming the row, before any plan is written. It is never converted,
 *   replaced or read as the operator.
 * The proposal gives the same result at the source and inside the schema
 * transaction: step 56 writes the row only on a fresh installation, which
 * never reaches the upgrade.
 */

function gate(): void {
  try { schemaTarget(OPERATOR_PRINCIPAL_VERSION); } catch { throw new UpgradeError("upgrade_unsupported", "none"); }
}

const decisionsSchema = z.object({}).strict();
export type OperatorDecisions = Record<string, never>;
/** The domain takes no decision: any key is refused as `upgrade_decisions_invalid`. */
export function normaliseOperatorDecisions(input: Record<string, unknown>): OperatorDecisions {
  gate();
  const refused = new FindingList();
  for (const key of Object.keys(input ?? {})) refused.add("decisions", key, "the operator act takes no decision");
  refused.raise("upgrade_decisions_invalid");
  if (!decisionsSchema.safeParse(input ?? {}).success) throw new UpgradeError("upgrade_decisions_invalid", "upgrade inspect");
  return {};
}

export const CREATE_OPERATOR_PRINCIPAL = "create_operator_principal";
const createPayload = z.object({ principalId: z.literal(OPERATOR_PRINCIPAL_ID) }).strict();
const reviewSchema = z.object({ principal: z.enum(["create", "present"]) }).strict();
export type OperatorReview = z.infer<typeof reviewSchema>;

/**
 * The bounded finding of a principal that holds the reserved ID without being
 * the reserved author (its kind and status escaped and cut), or null. Read-only.
 * The upgrade's refusal carries it as its details; `auth fence inspect` reports
 * it beside the fence's status.
 */
export function operatorCollisionFindings(database: Database.Database): UpgradeFindings | null {
  const collision = operatorCollision(database);
  if (!collision) return null;
  const found = new FindingList();
  found.add("remote_principals", OPERATOR_PRINCIPAL_ID,
    `the reserved operator ID names a principal of kind ${escapeDisplay(collision.kind, 64) ?? `<${typeof collision.kind}>`} and status ${escapeDisplay(collision.status, 64) ?? `<${typeof collision.status}>`}; it is never converted or replaced`);
  return found.details();
}

/**
 * Refuses a principal that holds the reserved ID without being the reserved
 * author, as `upgrade_operator_collision` with the row named (bounded) and
 * {@link OPERATOR_COLLISION_NEXT_STEP}. The upgrade's inspect (in every state
 * that leads to step 56: `upgrade_needed`, and `pre_fence` and `fenced`, whose
 * establishment or resume would refuse it) and apply call it before anything
 * else they do with the database; the proposal calls it again. `state` is the
 * recognised state the refusal reports.
 */
export function refuseOperatorCollision(database: Database.Database, state?: UpgradeState): void {
  const details = operatorCollisionFindings(database);
  if (details) throw new UpgradeError("upgrade_operator_collision", OPERATOR_COLLISION_NEXT_STEP, false, state, details);
}

/** Re-checks at execution that no row holds the reserved ID, then writes the reserved author. */
function executeCreate(database: Database.Database): void {
  gate();
  if (database.prepare("SELECT 1 FROM remote_principals WHERE id=? OR kind=? LIMIT 1").get(OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND)) {
    throw new Error(`Upgrade act ${CREATE_OPERATOR_PRINCIPAL} found the database other than its plan requires.`);
  }
  if (database.prepare(OPERATOR_PRINCIPAL_INSERT).run().changes !== 1) throw new Error(`Upgrade act ${CREATE_OPERATOR_PRINCIPAL} failed.`);
}

const kinds: ReadonlyArray<UpgradeActKind> = Object.freeze([
  { kind: CREATE_OPERATOR_PRINCIPAL, payload: createPayload, execute: database => executeCreate(database) },
] as UpgradeActKind[]);

/** The single proposal pass; see the module comment. */
export function proposeOperator(database: Database.Database, context: UpgradeProposalContext, decisions: OperatorDecisions,
  _prior: readonly UpgradeAct[] | null, _fresh: boolean): { acts: UpgradeAct[]; review: OperatorReview } {
  gate();
  void context; void decisions; void _prior; void _fresh;
  refuseOperatorCollision(database);
  if (database.prepare("SELECT 1 FROM remote_principals WHERE id=? LIMIT 1").get(OPERATOR_PRINCIPAL_ID)) return { acts: [], review: { principal: "present" } };
  return { acts: [{ kind: CREATE_OPERATOR_PRINCIPAL, payload: { principalId: OPERATOR_PRINCIPAL_ID } }], review: { principal: "create" } };
}

/** The operator's lines for the act and its review. */
export function describeOperator(_acts: readonly UpgradeAct[], review: OperatorReview): string[] {
  return [
    review.principal === "create"
      ? `Create the reserved local operator author ${OPERATOR_PRINCIPAL_ID}: it records local socket and offline lock writes from now on.`
      : `The reserved local operator author ${OPERATOR_PRINCIPAL_ID} exists and stays as it is.`,
    "It is provenance only: it cannot sign in, receive a token, hold a role or grant, or own a worker. Earlier installation / none history keeps its labels.",
  ];
}

/** The operator domain of the upgrade: from target 56 on, after the authority domain, with no decision keys. */
export const OPERATOR_ACT_DOMAIN: UpgradeActDomain<OperatorDecisions, OperatorReview> = Object.freeze({
  name: "operator",
  minimumTarget: OPERATOR_PRINCIPAL_VERSION,
  decisionKeys: Object.freeze([] as string[]),
  decisions: decisionsSchema as unknown as z.ZodType<OperatorDecisions>,
  review: reviewSchema as unknown as z.ZodType<OperatorReview>,
  kinds,
  normalise: normaliseOperatorDecisions,
  propose: proposeOperator,
  describe: describeOperator,
});

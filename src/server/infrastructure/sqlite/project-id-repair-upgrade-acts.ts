import type Database from "better-sqlite3";
import { z } from "zod";
import { KNOWLEDGE_IMPORT_ORIGIN_VERSION } from "./knowledge-import-origin-migration";
import {
  PROJECT_ID_REPAIR_LIMITS, PROJECT_ID_REPAIR_SETTING, readRepairEvidence, RepairEvidenceError, repairSources, type RepairEvidenceRefusal, type VerifiedRepairEvidence,
} from "./project-id-repair-evidence";
import {
  canonicalJson, FindingList, UpgradeError, type UpgradeAct, type UpgradeActDomain, type UpgradeActKind, type UpgradeProposalContext, type UpgradeState,
} from "./upgrade-contract";

/**
 * The import origins of the offline project ID repair, an act of the explicit
 * offline upgrade (from target 64 on, not registered anywhere outside the
 * upgrade). It is the only writer of those origins: the repair writes its
 * evidence alone, and step 64 and the quarantine write none.
 *
 * The domain takes no decision. Its proposal reads the evidence, at the source
 * and again inside the schema transaction, with the same result:
 * - absent: no act, and the upgrade is what it is without a repair;
 * - verified: one act, `record_import_origins`, which names the evidence by its
 *   run, digest and counts. The plan and its review hold no old project ID and
 *   no source ID; the act reads the pairs from the evidence itself;
 * - refused: `upgrade_project_repair_evidence`, before any plan is written.
 *
 * The act adds the origin of every recorded source that has none. After the
 * restore of a later backup some or all are there already: an equal one stays
 * as it is, as does an origin the evidence does not know (a transferred
 * project's), and a contradicting one is refused by the reader. The act is
 * proposed even when nothing is missing, so the plan does not depend on it.
 */

/** Refuses evidence that does not verify. It names the fixed category, never a stored value. No repeated command resolves it. */
function refuseEvidence(reason: RepairEvidenceRefusal, state?: UpgradeState): never {
  const found = new FindingList();
  found.add("controller_settings", PROJECT_ID_REPAIR_SETTING, `the evidence of the project ID repair was refused (${reason})`);
  throw new UpgradeError("upgrade_project_repair_evidence", "none", false, state, found.details());
}

/**
 * Read-only, at any schema from 49 on: the verified evidence, or null when the
 * database was never repaired. Refuses every other state as
 * `upgrade_project_repair_evidence`; `state` is the recognised state that
 * refusal reports.
 *
 * With a complete marker verified evidence has every expected origin, so this
 * is also the check of a completed upgrade before it is reported as applied.
 * The caller owns the database and has checked its fence.
 */
export function requireRepairEvidence(database: Database.Database, state?: UpgradeState): VerifiedRepairEvidence | null {
  const evidence = readRepairEvidence(database);
  if (evidence.state === "refused") return refuseEvidence(evidence.reason, state);
  return evidence.state === "verified" ? evidence : null;
}

const decisionsSchema = z.object({}).strict();
export type RepairOriginDecisions = Record<string, never>;
/** The domain takes no decision: any key is refused as `upgrade_decisions_invalid`. */
function normaliseDecisions(input: Record<string, unknown>): RepairOriginDecisions {
  const refused = new FindingList();
  for (const key of Object.keys(input ?? {})) refused.add("decisions", key, "the import origins take no decision");
  refused.raise("upgrade_decisions_invalid");
  return {};
}

export const RECORD_IMPORT_ORIGINS = "record_import_origins";
const counts = {
  mappings: z.number().int().min(1).max(PROJECT_ID_REPAIR_LIMITS.mappings),
  sources: z.number().int().min(0).max(PROJECT_ID_REPAIR_LIMITS.sources),
};
/** The repair's run (the form its evidence accepts) and digest, which bind every recorded entry, and its counts. */
const recordPayload = z.object({ receipt: z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/), digest: z.string().regex(/^[0-9a-f]{64}$/), ...counts }).strict();
export type RecordImportOriginsPayload = z.infer<typeof recordPayload>;
const reviewSchema = z.discriminatedUnion("repair", [
  z.object({ repair: z.literal("absent") }).strict(),
  z.object({ repair: z.literal("verified"), ...counts }).strict(),
]);
export type RepairOriginReview = z.infer<typeof reviewSchema>;

const payloadOf = ({ receipt: { receipt, digest, mappings, sources } }: VerifiedRepairEvidence): RecordImportOriginsPayload => ({ receipt, digest, mappings, sources });

/** The single proposal pass; see the module comment. */
function proposeOrigins(database: Database.Database, _context: UpgradeProposalContext, _decisions: RepairOriginDecisions,
  _prior: readonly UpgradeAct[] | null, _fresh: boolean): { acts: UpgradeAct[]; review: RepairOriginReview } {
  void _context; void _decisions; void _prior; void _fresh;
  const evidence = requireRepairEvidence(database);
  if (!evidence) return { acts: [], review: { repair: "absent" } };
  const payload = payloadOf(evidence);
  return { acts: [{ kind: RECORD_IMPORT_ORIGINS, payload }], review: { repair: "verified", mappings: payload.mappings, sources: payload.sources } };
}

/**
 * Verifies the evidence again after every earlier act, adds exactly the origins
 * it misses, and verifies once more that none is missing or contradicted.
 */
function executeRecord(database: Database.Database, payload: RecordImportOriginsPayload): void {
  const failed = (): never => { throw new Error(`Upgrade act ${RECORD_IMPORT_ORIGINS} found the database other than its plan requires.`); };
  const planned = (): VerifiedRepairEvidence => {
    const evidence = requireRepairEvidence(database);
    return evidence && canonicalJson(payloadOf(evidence)) === canonicalJson(payload) ? evidence : failed();
  };
  const evidence = planned();
  // The reader refused every origin of these projects with another derivation, so a conflict here is an equal pair.
  const insert = database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,?,?) ON CONFLICT(project_id,source_id) DO NOTHING");
  let added = 0;
  try {
    for (const { from, to, sourceId } of repairSources(database, evidence)) added += insert.run(to, sourceId, from).changes;
  } catch (error) {
    if (error instanceof RepairEvidenceError) refuseEvidence(error.reason);
    throw error;
  }
  if (added !== evidence.missingOrigins || planned().missingOrigins !== 0) failed();
}

const kinds: ReadonlyArray<UpgradeActKind> = Object.freeze([
  { kind: RECORD_IMPORT_ORIGINS, payload: recordPayload, execute: (database, payload) => executeRecord(database, payload as RecordImportOriginsPayload) },
] as UpgradeActKind[]);

/** The operator's lines; none without a repair. */
function describeOrigins(_acts: readonly UpgradeAct[], review: RepairOriginReview): string[] {
  if (review.repair === "absent") return [];
  const projects = `${review.mappings} project(s) whose ID was repaired offline`;
  if (review.sources === 0) return [`No import origin is needed for the ${projects}: none of them had a Hub source.`];
  return [
    `Record the import origins of ${review.sources} Hub source(s) of the ${projects}. Imported records keep their IDs, and origins already recorded stay as they are.`,
    "Those sources take no new import into these projects.",
  ];
}

/** The import origins of the project ID repair: from target 64 on, after every other domain, with no decision keys. */
export const REPAIR_ORIGIN_ACT_DOMAIN: UpgradeActDomain<RepairOriginDecisions, RepairOriginReview> = Object.freeze({
  name: "importOrigins",
  minimumTarget: KNOWLEDGE_IMPORT_ORIGIN_VERSION,
  decisionKeys: Object.freeze([] as string[]),
  decisions: decisionsSchema as unknown as z.ZodType<RepairOriginDecisions>,
  review: reviewSchema as unknown as z.ZodType<RepairOriginReview>,
  kinds,
  normalise: normaliseDecisions,
  propose: proposeOrigins,
  describe: describeOrigins,
});

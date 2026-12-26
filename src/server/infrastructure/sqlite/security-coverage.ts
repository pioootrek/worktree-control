import { REMOTE_REGISTRATION_SECURITY_TABLES, REMOTE_REGISTRATION_VERSION, remoteRegistrationFenceTriggers } from "./remote-registration-migration";
import { TEST_RUN_ORIGIN_TABLES, TEST_RUN_ORIGIN_VERSION, testRunOriginFenceTriggers, testRunOriginTriggers } from "./test-run-origin-migration";
import { CLAIM_CUTOVER_VERSION, CLAIM_CLOCK_TABLES, claimClockFenceTriggers, claimCutoverTriggers, switchGuard } from "./claim-cutover-migration";
import { SECURITY_TABLES, securityTriggers } from "./security-fence-migration";
import { UPGRADE_MARKER_SECURITY_TABLES, upgradeMarkerTriggers } from "./upgrade-marker-migration";
import { PROJECT_MAPPING_SECURITY_TABLES, projectMappingFenceTriggers, projectMappingTriggers } from "./mapping-structure-migration";
import { ACCOUNT_GRANTS_SECURITY_TABLES, accountGrantsFenceTriggers, accountGrantsTriggers } from "./account-grants-migration";
import { FENCE_EPOCH_VERSION, fenceEpochTriggers } from "./fence-epoch-migration";
import { IDEMPOTENCY_FENCE_TABLES, IDEMPOTENCY_FENCE_VERSION, idempotencyFenceTriggers } from "./idempotency-fence-migration";
import { OPERATOR_PRINCIPAL_VERSION, OPERATOR_SUBMITTER_GUARDS, OPERATOR_SUBMITTER_VERSION, operatorPrincipalTriggers } from "./operator-principal-migration";
import { OWNER_CONTINUITY_SECURITY_TABLES, OWNER_CONTINUITY_VERSION, ownerContinuityFenceTriggers, ownerContinuityTriggers } from "./owner-continuity-migration";
import { ROLE_REVISION_SECURITY_TABLES, ROLE_REVISION_VERSION, roleRevisionFenceTriggers, roleRevisionTriggers } from "./role-revision-migration";
import { COORDINATION_SESSION_SECURITY_TABLES, COORDINATION_SESSION_VERSION, coordinationSessionFenceTriggers, coordinationSessionTriggers } from "./coordination-session-migration";
import { CLAIM_SLOT_SECURITY_TABLES, CLAIM_SLOT_VERSION, claimSlotFenceTriggers, claimSlotTriggers } from "./registration-claim-slot-migration";

type Trigger = { name: string; sql: string };

/**
 * Fence coverage per schema step: the frozen schema-49 list first, then each
 * later step's own additions. A step adds tables and their triggers; it never
 * names a trigger an earlier step created.
 */
export const SECURITY_COVERAGE: ReadonlyArray<{ version: number; tables: readonly string[]; triggers: ReadonlyArray<Trigger> }> = [
  { version: 49, tables: SECURITY_TABLES, triggers: securityTriggers },
  { version: 50, tables: UPGRADE_MARKER_SECURITY_TABLES, triggers: upgradeMarkerTriggers },
  { version: 51, tables: PROJECT_MAPPING_SECURITY_TABLES, triggers: projectMappingFenceTriggers },
  { version: 52, tables: ACCOUNT_GRANTS_SECURITY_TABLES, triggers: accountGrantsFenceTriggers },
  // Added after the step-54 replacement: its triggers have the transaction-epoch body from the start.
  { version: IDEMPOTENCY_FENCE_VERSION, tables: IDEMPOTENCY_FENCE_TABLES, triggers: idempotencyFenceTriggers },
  // The owner continuity record and its members (step 57), with the transaction-epoch body from the start.
  { version: OWNER_CONTINUITY_VERSION, tables: OWNER_CONTINUITY_SECURITY_TABLES, triggers: ownerContinuityFenceTriggers },
  // The role-set revisions (step 58), with the transaction-epoch body from the start.
  { version: ROLE_REVISION_VERSION, tables: ROLE_REVISION_SECURITY_TABLES, triggers: roleRevisionFenceTriggers },
  // The coordination sessions (step 59), with the transaction-epoch body from the start.
  { version: COORDINATION_SESSION_VERSION, tables: COORDINATION_SESSION_SECURITY_TABLES, triggers: coordinationSessionFenceTriggers },
  // The claim slot floor and the claim slots (step 60), with the transaction-epoch body from the start.
  { version: CLAIM_SLOT_VERSION, tables: CLAIM_SLOT_SECURITY_TABLES, triggers: claimSlotFenceTriggers },
  { version: CLAIM_CUTOVER_VERSION, tables: CLAIM_CLOCK_TABLES, triggers: claimClockFenceTriggers },
  { version: TEST_RUN_ORIGIN_VERSION, tables: TEST_RUN_ORIGIN_TABLES, triggers: testRunOriginFenceTriggers },
  { version: REMOTE_REGISTRATION_VERSION, tables: REMOTE_REGISTRATION_SECURITY_TABLES, triggers: remoteRegistrationFenceTriggers },
];

/**
 * Replacements of fence triggers by name. From its version on, a replacement
 * is the one effective definition of a trigger an earlier coverage step
 * created; below it, the historical definition stays exactly as it was. A
 * replacement adds no name and removes none. Step 54 gives every fence
 * trigger the transaction epoch (`fence-epoch-migration.ts`).
 */
export const SECURITY_REPLACEMENTS: ReadonlyArray<{ version: number; triggers: ReadonlyArray<Trigger> }> = [
  { version: FENCE_EPOCH_VERSION, triggers: fenceEpochTriggers },
];

/**
 * Triggers other than the fence's, per schema step (none before 51): the
 * project-mapping stamping, immutability and append-only guards (51), the
 * account grants' insert and immutability guards (52) and the reserved
 * operator author's singleton, immutability and no-authority guards (56), and
 * the owner continuity record's append-once guards with the retired owner kind
 * and owner session (57), and the role-set revisions' guards with the triggers
 * on the grants table that advance them (58), and the coordination sessions'
 * insert-once, binding, first-use and terminal guards (59), and the claim
 * slots' insert, transition, deletion and retirement guards with the floor's
 * one-row and advance guards (60). The
 * step-56 rebuild re-creates the fence triggers of `remote_principals` with
 * their step-54 text, so no fence definition moves. Together
 * with the effective fence coverage they are every trigger a database of that
 * version has, and recognition accepts no other.
 */
export const STEP_TRIGGERS: ReadonlyArray<{ version: number; triggers: ReadonlyArray<Trigger> }> = [
  { version: 51, triggers: projectMappingTriggers },
  { version: 52, triggers: accountGrantsTriggers },
  { version: OPERATOR_PRINCIPAL_VERSION, triggers: operatorPrincipalTriggers },
  { version: OWNER_CONTINUITY_VERSION, triggers: ownerContinuityTriggers },
  { version: ROLE_REVISION_VERSION, triggers: roleRevisionTriggers },
  { version: COORDINATION_SESSION_VERSION, triggers: coordinationSessionTriggers },
  { version: CLAIM_SLOT_VERSION, triggers: claimSlotTriggers },
  { version: CLAIM_CUTOVER_VERSION, triggers: claimCutoverTriggers },
  { version: TEST_RUN_ORIGIN_VERSION, triggers: testRunOriginTriggers },
];

/**
 * The effective fence triggers of a database at `version`, each with the step
 * whose definition is in effect: the coverage of every step up to `version`,
 * in its order, with every replacement up to `version` applied by name.
 * Throws when a coverage step repeats a name or a replacement names a trigger
 * that is not covered, so a later step can neither append a duplicate nor
 * replace nothing.
 */
function effectiveFenceTriggers(version: number): Array<Trigger & { step: number }> {
  const triggers = new Map<string, Trigger & { step: number }>();
  for (const step of SECURITY_COVERAGE) {
    if (step.version > version) continue;
    for (const trigger of step.triggers) {
      if (triggers.has(trigger.name)) throw new Error(`Duplicate fence trigger ${trigger.name}.`);
      triggers.set(trigger.name, { ...trigger, step: step.version });
    }
  }
  for (const step of SECURITY_REPLACEMENTS) {
    if (step.version > version) continue;
    const names = new Set<string>();
    for (const trigger of step.triggers) {
      if (!triggers.has(trigger.name) || names.has(trigger.name)) throw new Error(`Fence trigger replacement ${trigger.name} does not replace exactly one trigger.`);
      names.add(trigger.name);
      triggers.set(trigger.name, { ...trigger, step: step.version });
    }
  }
  return [...triggers.values()];
}

export function securityTriggersAt(version: number): Trigger[] {
  return effectiveFenceTriggers(version).map(({ name, sql }) => ({ name, sql }));
}

/** Every trigger of a database at `version`, with the step whose definition it has: fence coverage first. Step 63 retires two guards of step 56. */
export function schemaTriggersAt(version: number): Array<Trigger & { step: number }> {
  return [...effectiveFenceTriggers(version), ...STEP_TRIGGERS.filter(step => step.version <= version)
    .flatMap(step => step.triggers.filter(trigger => version < OPERATOR_SUBMITTER_VERSION || !OPERATOR_SUBMITTER_GUARDS.includes(trigger.name)).map(trigger => version >= CLAIM_CUTOVER_VERSION && trigger.name === switchGuard.name
      ? { ...switchGuard, step: CLAIM_CUTOVER_VERSION } : { ...trigger, step: step.version }))];
}

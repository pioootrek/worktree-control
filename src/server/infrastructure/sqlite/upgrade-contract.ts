import type Database from "better-sqlite3";
import type { z } from "zod";
import type { MaintenanceBackupCategory } from "../../maintenance-backup-failure";

/**
 * The shared vocabulary of the explicit offline upgrade and of the offline project ID repair before it: their errors,
 * canonical JSON, limits and the interface of an act domain. It imports no upgrade module, so `upgrade-plan.ts` (the plan and its
 * registry) and each domain (`mapping-upgrade-acts.ts`, `authority-upgrade-acts.ts`) can both depend on it
 * without importing each other in a cycle. `upgrade-plan.ts` re-exports it.
 */

/** The four states of an installation's database; see `docs/architecture.md`. */
export type UpgradeState = "current" | "upgrade_needed" | "pre_fence" | "fenced";
/**
 * The operator's next step, named by its command. `start the controller`: an
 * ordinary start confirms a prepared witness that `auth fence inspect`
 * classifies as automatic recovery; no quarantine is needed. `resolve the
 * operator ID collision`: a principal already holds the reserved operator ID,
 * which no command of the fence or the upgrade converts or replaces; a
 * reviewed migration of that principal comes first, and inspecting again
 * changes nothing. `resolve the unsupported account IDs`: from target 57 an
 * account whose ID the account operations cannot represent stops the plan;
 * the upgrade never renames, drops or changes it, so a reviewed migration of
 * those accounts comes first, and inspecting again changes nothing.
 * `resolve the owner continuity failure`: from target 57 the fence cannot be
 * established or resumed because the versioned owner reader refuses the
 * database (an owner ID it cannot read exactly, more than 64 owners, or a
 * continuity record that does not match); a reviewed migration comes first,
 * and inspecting, establishing or resuming again changes nothing. A database
 * already at schema 57 whose record does not match never reaches that
 * classification: opening it runs `validateDatabase`, whose `owner continuity`
 * invariant refuses it first, as its `owner session` invariant refuses a
 * converted database where the stored revocation of a retired owner session is
 * missing (status not `revoked`) or incomplete (no `revoked_at`) (that rule
 * comes first when both are broken). The upgrade reports either opening refusal as
 * `upgrade_failed` with this step, the fence as `security_fence_pending`, both
 * with {@link OWNER_CONTINUITY_OPENING_GUIDANCE}.
 * `project-ids inspect`: a Knowledge project ID is outside the contract
 * grammar and stops the upgrade; that command lists every such ID and changes
 * none. It is also the next step of its own refusals and, with `--mapping`,
 * how a repair plan is prepared. `project-ids apply`: that plan is ready, or
 * the same command can run again. `project-ids imports`: the listing of
 * recorded import results can start again.
 */
export type UpgradeNextStep = "none" | "upgrade inspect" | "upgrade apply" | "auth fence inspect" | "auth fence establish" | "auth fence resume" | "stop the controller"
  | "start the controller" | "resolve the operator ID collision" | "resolve the unsupported account IDs" | "resolve the owner continuity failure"
  | "project-ids inspect" | "project-ids apply" | "project-ids imports";
/** The next step while a Knowledge project ID is outside the contract grammar, and of a refused `project-ids inspect`. */
export const PROJECT_IDS_NEXT_STEP: UpgradeNextStep = "project-ids inspect";
/**
 * The next step of every report of the reserved operator ID held by another
 * principal (`auth fence inspect`, the upgrade's refusal): a reviewed
 * migration of that principal, never another inspection, establishment,
 * resume or upgrade, which would refuse it again.
 */
export const OPERATOR_COLLISION_NEXT_STEP: UpgradeNextStep = "resolve the operator ID collision";
/** The next step of the refusal of account IDs the account operations cannot represent (`upgrade_account_id_unsupported`). */
export const UNSUPPORTED_ACCOUNT_ID_NEXT_STEP: UpgradeNextStep = "resolve the unsupported account IDs";
/**
 * The next step, from target 57, of a pre-fence or fenced database whose
 * owner identity the versioned owner reader refuses (`upgrade inspect` and
 * `apply`, `auth fence inspect`), after a reserved-operator collision, and of
 * {@link UpgradeOwnerContinuityOpeningError}. Only a database that opens is
 * classified: at schema 57 a mismatched continuity record stops the opening's
 * validation before any of them runs.
 */
export const OWNER_CONTINUITY_NEXT_STEP: UpgradeNextStep = "resolve the owner continuity failure";
/**
 * The public guidance, fixed text with no stored value, when the opening of an
 * explicit offline command (`upgrade inspect` and `apply`, `auth fence
 * inspect`, `establish` and `resume`) is refused by step 57's `owner
 * continuity` or `owner session` invariant, alone or together, before the
 * upgrade or fence action itself runs: no plan, backup, witness or commit of
 * it. It promises no more than that: the fence maintenance's ordinary
 * ownership may already have completed an interrupted restore or adjusted
 * file modes. The upgrade prints it as `upgrade_failed` with
 * {@link OWNER_CONTINUITY_NEXT_STEP}, the fence as `security_fence_pending`.
 * It names no command to run again: every one of them opens the database the
 * same way and is refused the same way.
 */
export const OWNER_CONTINUITY_OPENING_GUIDANCE = "The database fails an owner continuity invariant when it is opened: the owner continuity record "
  + "is missing or does not match the converted owner accounts, or the stored revocation of a retired owner session is missing or incomplete, "
  + "and no offline command can read the database past that refusal. The requested upgrade or fence action did not proceed. "
  + "Keep the database, its witness and backups; resolve the owner continuity failure through a reviewed migration.";
/**
 * The upgrade's ownership (`upgrade inspect` and `apply`) refused because its
 * inspection-only opening, from target 57, threw step 57's typed `owner
 * continuity` or `owner session` invariant (`OwnerContinuityInvariantError`): before any plan,
 * backup, witness or write. The message is that invariant's exact text, and
 * the invariant stays the `cause`; the CLI prints `upgrade_failed` with
 * {@link OWNER_CONTINUITY_OPENING_GUIDANCE}. Nothing else throws it.
 */
export class UpgradeOwnerContinuityOpeningError extends Error {
  constructor(cause: Error) {
    super(cause.message);
    this.name = "UpgradeOwnerContinuityOpeningError";
    Object.defineProperty(this, "cause", { value: cause, enumerable: false, writable: true, configurable: true });
  }
}
export type UpgradeErrorCode =
  | "upgrade_unsupported" | "upgrade_invalid_input" | "upgrade_owner_running" | "upgrade_wrong_state" | "upgrade_owner_changed"
  | "upgrade_plan_missing" | "upgrade_plan_invalid" | "upgrade_plan_foreign" | "upgrade_plan_mismatch" | "upgrade_base_changed"
  | "upgrade_step_mismatch" | "upgrade_plan_storage" | "upgrade_backup_failed" | "upgrade_rehearsal_failed" | "upgrade_restore_unfinished" | "upgrade_witness_unchanged"
  | "upgrade_source_changed" | "upgrade_outcome_uncertain"
  | "upgrade_decisions_invalid" | "upgrade_plan_unproposed" | "upgrade_plan_bounds"
  | "upgrade_mapping_collision" | "upgrade_mapping_dangling" | "upgrade_mapping_divergent" | "upgrade_mapping_unexpected"
  | "upgrade_mapping_journal" | "upgrade_mapping_malformed" | "upgrade_mapping_clock"
  | "upgrade_authority_malformed" | "upgrade_authority_unexpected" | "upgrade_operator_collision" | "upgrade_account_id_unsupported" | "upgrade_project_ids_invalid"
  | "upgrade_project_repair_evidence" | "upgrade_legacy_confirmation_required" | "upgrade_authentication_malformed" | "upgrade_authentication_unsupported"
  | "upgrade_required" | "upgrade_intermediate_schema" | "upgrade_history_unrecognized"
  // The offline project ID repair. All but the last are refusals from before its witness is pending.
  | "project_ids_mapping_invalid" | "project_ids_plan_invalid" | "project_ids_plan_changed" | "project_ids_schedule_refused" | "project_ids_links_refused"
  | "project_ids_evidence_refused" | "project_ids_imports_refused" | "project_ids_backup_failed" | "project_ids_rehearsal_failed" | "project_ids_witness_unchanged"
  | "project_ids_outcome_uncertain";
/** What a failed maintenance backup leaves the operator to check. */
const BACKUP_GUIDANCE = "The backup directory needs free space for the database and its attachments. "
  + "If it already exists, it must belong to this user with mode 0700, and no parent directory may be writable by group or others. "
  + "An interrupted attempt can leave a hidden .partial- directory there, which is not a usable backup.";
const MESSAGES: Readonly<Record<UpgradeErrorCode, string>> = {
  upgrade_unsupported: "Unsupported schema target.",
  upgrade_invalid_input: "The upgrade command is invalid.",
  upgrade_owner_running: "The controller is running; the upgrade runs offline only.",
  upgrade_wrong_state: "The database is not in the state this command needs.",
  upgrade_owner_changed: "The installation owner differs from the one the security witness records.",
  upgrade_plan_missing: "No upgrade plan exists for this database.",
  upgrade_plan_invalid: "The upgrade plan is unreadable, malformed, of another format or contains an unknown act.",
  upgrade_plan_foreign: "The upgrade plan belongs to another database.",
  upgrade_plan_mismatch: "The upgrade plan is not the one named by --expect.",
  upgrade_base_changed: "The database or its security witness changed after the plan was written or the earlier page was read.",
  upgrade_step_mismatch: "The plan's schema steps differ from this release's.",
  upgrade_plan_storage: "The upgrade plan directory is unsafe or holds unexpected entries.",
  upgrade_backup_failed: "The pre-upgrade backup could not be written or validated; nothing was changed. " + BACKUP_GUIDANCE,
  upgrade_rehearsal_failed: "The upgrade stopped at its rehearsal on a private copy of the pre-upgrade backup; the database, its security witness, credentials and plan are unchanged, and the backup was kept. The details name the cause.",
  upgrade_restore_unfinished: "An interrupted restore must be completed first; nothing was changed.",
  upgrade_witness_unchanged: "The pending security witness could not be published; the witness and the database are unchanged.",
  upgrade_source_changed: "The database reopened for writing is not the one inspected; nothing was written to it.",
  upgrade_outcome_uncertain: "The upgrade stopped after the security witness was set to pending.",
  upgrade_decisions_invalid: "The operator decisions are malformed, conflicting, not allowed at this target or name no such row; no plan was written.",
  upgrade_plan_unproposed: "The plan's acts or review are not what this database and the plan's decisions produce.",
  upgrade_plan_bounds: "The plan would exceed its limits; it is refused, never truncated, and no plan was written.",
  upgrade_mapping_collision: "One ID names rows of more than one of registrations, projects and remote identities; no plan was written.",
  upgrade_mapping_dangling: "A link, binding or parent names a missing row; no plan was written.",
  upgrade_mapping_divergent: "A remote identity's bindings lead to more than one project and need an explicit decision; no plan was written.",
  upgrade_mapping_unexpected: "A registration or remote identity has a parent project although the upgrade is needed; no plan was written.",
  upgrade_mapping_journal: "The project mapping journal is inconsistent; no plan was written.",
  upgrade_mapping_malformed: "A stored value the project mapping depends on is malformed; no plan was written.",
  upgrade_mapping_clock: "The project mapping clock cannot advance once for every attach and map act; no plan was written.",
  upgrade_authority_malformed: "A stored value the authority reset depends on is malformed, of an unknown kind or status, or cannot advance; no plan was written.",
  upgrade_authority_unexpected: "Grants of the new model are stored although the upgrade is needed; no plan was written.",
  upgrade_operator_collision: "A principal already holds the reserved operator ID; it is never converted or replaced. Nothing was written. Keep the database, its witness and backups; resolve the conflict through a reviewed migration of that principal before the fence or the upgrade can continue.",
  upgrade_account_id_unsupported: "An account's ID cannot be used by the account operations, which accept 1 to 160 characters of ASCII letters, digits, '.', '_', ':' and '-', beginning with a letter or digit. No account was renamed, dropped or changed, and no plan was written. Keep the database, its witness and backups; resolve those accounts through a reviewed migration before the upgrade can continue.",
  upgrade_project_ids_invalid: "A Knowledge project's ID does not match the contract grammar, 1 to 160 characters of ASCII letters, digits, '.', '_', ':' and '-', beginning with a letter or digit. The upgrade never renames or drops a project. Keep the database, its witness and backups; project-ids inspect lists every such ID, active and archived. "
    + "To repair them offline, give each one a new ID in a mapping file, prepare a plan with project-ids inspect --mapping FILE and run it with project-ids apply, which takes a backup first. Then run upgrade inspect again.",
  upgrade_project_repair_evidence: "The stored evidence of the offline project ID repair is incomplete, damaged or contradicted by the database, so the import origins of the repaired projects cannot be proven. "
    + "No plan was written and no origin was recorded. Keep the database, its witness and backups; resolve the evidence through a reviewed migration, or restore a backup in which it verifies.",
  upgrade_legacy_confirmation_required: "The stored authentication mode is legacy, which this release no longer has. The upgrade converts it only to token mode, and only when you confirm it: "
    + "add \"convertLegacyTo\": \"token\" to a JSON decisions file and run upgrade inspect --decisions FILE. The conversion clears any stored installation token; "
    + "generate a new one offline with auth token generate after the upgrade and before the first start. No plan was written.",
  upgrade_authentication_malformed: "The stored authentication policy is malformed, or its generation cannot advance for the conversion and the new installation token; no plan was written. "
    + "Keep the database, its witness and backups; resolve the policy through a reviewed migration before the upgrade can continue.",
  upgrade_authentication_unsupported: "The database is complete at this schema but holds the retired legacy authentication mode, which this release can neither use nor convert at this schema. Nothing was converted or written. "
    + "Keep the database, its witness and backups; restore a backup taken at a released schema, if one exists, or resolve the policy through a reviewed migration.",
  upgrade_required: "This database requires an explicit offline upgrade before ordinary access.",
  upgrade_intermediate_schema: "The database is at an unreleased intermediate schema, which this release neither opens nor upgrades. The database was not changed. "
    + "Keep the database, its witness and backups; restore a backup taken at a released schema, if one exists, or have the database reviewed before anything else is run on it.",
  // Another build, an edit and damage look the same here, so the text names no cause.
  upgrade_history_unrecognized: "Unsupported or unrecognized database schema (migration checksum or name): the migration history recorded in the database is not one this release recognizes, so it neither opens nor upgrades it. "
    + "The database was not changed, and running the command again gives the same refusal. "
    + "Keep the database, its witness and backups; use a compatible release, restore a backup that this release verifies, if one exists, or have the database reviewed before anything else is run on it.",
  project_ids_mapping_invalid: "The project ID mapping is unreadable, malformed or beyond its limits, or it does not name exactly the projects with an invalid ID, once each, with a valid new ID of its own. "
    + "This command changed no project ID and wrote no plan. Correct the mapping file, {\"format\":1,\"projects\":[{\"from\":\"...\",\"to\":\"...\"}]}, and run project-ids inspect --mapping FILE again.",
  project_ids_plan_invalid: "The project ID repair plan is missing, unreadable, malformed, beyond its limits or of another database, or its directory is unsafe. "
    + "This command changed no project ID. Prepare a plan with project-ids inspect --mapping FILE.",
  project_ids_plan_changed: "The project ID repair plan is not the one named by --expect, or the database, its security witness or the export schedule files no longer match it. "
    + "This command changed no project ID. Prepare and review a new plan with project-ids inspect --mapping FILE.",
  project_ids_schedule_refused: "The export schedule files stop the project ID repair: one is unsafe, invalid or missing, changed while it was read, or already names a new ID of the mapping. "
    + "This command changed no project ID and no schedule file. Keep the files; if a new ID is already named there, choose another one.",
  project_ids_links_refused: "The stored references to the projects stop the project ID repair: one cannot be read or rewritten safely, or a new ID of the mapping is already in use. "
    + "This command changed no project ID. If a new ID is in use, choose another one; otherwise keep the database, its witness and backups for a reviewed migration.",
  project_ids_evidence_refused: "The evidence of a project ID repair is incomplete, damaged or contradicted by the database, belongs to another repair, or would exceed its limits. "
    + "This command changed no project ID. Keep the database, its witness and backups, and do not edit the evidence.",
  project_ids_imports_refused: "The recorded imports cannot be listed: the stored results cannot be selected safely, or there are more than the listing can hold. "
    + "No import was run and nothing was changed.",
  project_ids_backup_failed: "The backup before the project ID repair could not be written or validated; nothing was changed. " + BACKUP_GUIDANCE,
  project_ids_rehearsal_failed: "The project ID repair stopped at its rehearsal on a private copy of its backup; the database, its security witness and the plan are unchanged, and the backup was kept. The details name the cause.",
  project_ids_witness_unchanged: "The pending security witness of the project ID repair could not be published; the witness and the database are unchanged.",
  project_ids_outcome_uncertain: "The project ID repair stopped after the attempt to set its security witness to pending. The details say what is proven about the repair transaction and the witness. "
    + "Take only the next step named here: while that is auth fence resume, do not run project-ids apply. Keep the database, its witness and backups.",
};
/** The proof of a commit in an error's message: the repair keeps the schema, so its transaction is not named as the upgrade's. */
const committedText = (code: UpgradeErrorCode) => code.startsWith("project_ids_") ? " The repair transaction committed." : " The schema transaction committed.";

/** One offending row of a refusal: where it is, its ID (control characters escaped) and what is wrong. */
export interface UpgradeFinding { readonly table: string; readonly id: string; readonly problem: string }
/** The offending rows of a refusal, bounded: `count` is the total, `truncated` says whether `findings` is cut. */
export interface UpgradeFindings { readonly findings: readonly UpgradeFinding[]; readonly count: number; readonly truncated: boolean }
/** The most findings one refusal lists; the count is always complete. */
export const UPGRADE_FINDINGS_LIMIT = 100;
/**
 * The bounds of one refusal's details: a finding's table and problem text (code
 * points, cut with `…`), the samples a problem embeds from a list (see
 * {@link sampled}), and the serialised details as a whole (UTF-8 bytes of their
 * JSON). Beyond the byte bound the last findings are dropped and `truncated`
 * is set; `count` stays complete.
 */
export const UPGRADE_DETAILS_LIMITS = { table: 64, problem: 400, samples: 5, bytes: 64 * 1024 } as const;

function cutText(value: string, limit: number): string {
  const points = [...value];
  return points.length > limit ? `${points.slice(0, limit).join("")}…` : value;
}
/**
 * A bounded list for a finding's text: the first {@link UPGRADE_DETAILS_LIMITS}
 * `samples` items, then "and N more (M in all)" when there are more.
 */
export function sampled(items: readonly string[], limit: number = UPGRADE_DETAILS_LIMITS.samples): string {
  const shown = items.slice(0, limit).join(", ");
  return items.length > limit ? `${shown} and ${items.length - limit} more (${items.length} in all)` : shown;
}
/**
 * The details of a refusal from its first findings and the complete count,
 * every text bounded and the whole JSON within the byte bound.
 */
export function boundedFindings(findings: readonly UpgradeFinding[], count: number): UpgradeFindings {
  const items = findings.slice(0, UPGRADE_FINDINGS_LIMIT).map(finding => ({
    table: cutText(finding.table, UPGRADE_DETAILS_LIMITS.table), id: escapeDisplay(finding.id, 200) ?? "", problem: cutText(finding.problem, UPGRADE_DETAILS_LIMITS.problem),
  }));
  const size = () => Buffer.byteLength(JSON.stringify({ findings: items, count, truncated: true }), "utf8");
  while (items.length > 0 && size() > UPGRADE_DETAILS_LIMITS.bytes) items.pop();
  return { findings: items, count, truncated: count > items.length };
}

/**
 * Every refusal or failure of the upgrade and of the project ID repair. `nextStep`
 * names the operator's next command; `committed` is true only when this run's
 * transaction is proven committed, and its absence proves nothing. Messages carry no secrets, paths or file contents. The unsupported
 * refusal keeps the text of `schemaTarget`, as every other target refusal does.
 * A refusal about rows carries them in `details` (IDs only), never in the message.
 * A failed backup (`upgrade_backup_failed`, `project_ids_backup_failed`) names its fixed category in
 * `backupCategory`; the first failure is the non-enumerable `cause` and stays internal.
 */
export class UpgradeError extends Error {
  readonly backupCategory?: MaintenanceBackupCategory;
  constructor(readonly code: UpgradeErrorCode, readonly nextStep: UpgradeNextStep, readonly committed = false, readonly state?: UpgradeState, readonly details?: UpgradeFindings,
    backup?: { readonly category: MaintenanceBackupCategory; readonly cause: unknown }) {
    super(code === "upgrade_unsupported" ? MESSAGES[code] : `${code}: ${MESSAGES[code]}${committed ? committedText(code) : ""} Next step: ${nextStep}.`,
      backup && { cause: backup.cause });
    this.name = "UpgradeError";
    this.backupCategory = backup?.category;
  }
}

/**
 * Collects findings, keeping the first {@link UPGRADE_FINDINGS_LIMIT} and
 * counting all; the refusal's details are bounded by {@link boundedFindings}.
 */
export class FindingList {
  private readonly items: UpgradeFinding[] = [];
  private total = 0;
  add(table: string, id: string, problem: string): void {
    this.total++;
    if (this.items.length < UPGRADE_FINDINGS_LIMIT) this.items.push({ table, id, problem });
  }
  /** Counts `count` further findings that are not listed (a bounded query found more rows than it read). */
  more(count: number): void { this.total += count; }
  get count(): number { return this.total; }
  /** The bounded details of what was found. */
  details(): UpgradeFindings { return boundedFindings(this.items, this.total); }
  /** Throws the refusal when anything was found. */
  raise(code: UpgradeErrorCode): void {
    if (this.total === 0) return;
    throw new UpgradeError(code, "upgrade inspect", false, undefined, this.details());
  }
}

/**
 * A stored text for the operator's terminal: every C0 and C1 control character,
 * DEL, the bidirectional overrides and isolates and the line and paragraph
 * separators are written as `\u{hex}`, and a backslash as `\\`, so the escape is
 * unambiguous. Longer values are cut at `limit` code points and end with `…`.
 * A value that is not text is shown as null.
 */
export function escapeDisplay(value: unknown, limit = 200): string | null {
  if (typeof value !== "string") return null;
  const points = [...value];
  const shown = points.slice(0, limit).map(point => {
    const code = point.codePointAt(0)!;
    if (point === "\\") return "\\\\";
    if (code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
      || code === 0x2028 || code === 0x2029 || code === 0x200e || code === 0x200f || code === 0x061c) return `\\u{${code.toString(16)}}`;
    return point;
  }).join("");
  return points.length > limit ? `${shown}…` : shown;
}

/**
 * Canonical JSON: object keys sorted by UTF-16 code units, no whitespace, only
 * strings, safe integers, booleans, null, arrays and plain objects. Anything
 * else is refused rather than given a second spelling.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) throw new UpgradeError("upgrade_plan_invalid", "upgrade inspect");
    return String(value);
  }
  if (Array.isArray(value)) {
    // Every index, so a hole is refused rather than skipped (map skips holes).
    const items: string[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) throw new UpgradeError("upgrade_plan_invalid", "upgrade inspect");
      items.push(canonicalJson(value[index]));
    }
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.some(([, entry]) => entry === undefined)) throw new UpgradeError("upgrade_plan_invalid", "upgrade inspect");
    return `{${entries.sort(([a], [b]) => compareText(a, b)).map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  throw new UpgradeError("upgrade_plan_invalid", "upgrade inspect");
}
/** UTF-16 code unit order, the order of canonical keys and of every sorted list in a plan. */
export function compareText(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/**
 * The plan is read whole into memory by finite offline maintenance only. 8 MiB
 * matches the backup manifest bound (`BACKUP_LIMITS.manifestBytes`), which
 * already holds 50 000 entries; a project mapping is one act per registration
 * or remote identity (and one per created project), each a few hundred bytes,
 * with a bounded review entry beside it. A larger installation is refused,
 * never truncated.
 */
export const UPGRADE_PLAN_LIMITS = { bytes: 8 * 1024 * 1024, acts: 50_000, depth: 16, temporaries: 64 } as const;

export interface UpgradeAct { kind: string; payload: unknown }
/**
 * Facts every act sees during execution, inside the one schema transaction:
 * the plan's source and target, its hash, this run's receipt and one time for
 * the whole run. Acts must not depend on anything outside these, the plan and
 * the database.
 */
export interface UpgradeActContext { source: number; target: number; planHash: string; receipt: string; at: string }
/**
 * Where a domain's proposal runs: `schemaVersion` is the schema of the
 * connection it reads (the source at inspect and in the pre-check, the target
 * inside the schema transaction), `source` and `target` are the plan's.
 */
export interface UpgradeProposalContext { schemaVersion: number; source: number; target: number }
/**
 * One kind of data act:
 * - `payload` is the strict schema of one act's data; the plan carries it, and
 *   the plan hash covers it like every other field (values must be strings,
 *   safe integers, booleans, null, arrays or objects of those);
 * - `execute` runs inside the one schema transaction after the structural
 *   steps, at the target, with foreign keys off (see `initializeSchema`); it
 *   re-checks its own preconditions and throws on a mismatch, must leave no
 *   violation and must not write `upgrade_marker`.
 */
export interface UpgradeActKind<Payload = unknown> {
  readonly kind: string;
  readonly payload: z.ZodType<Payload>;
  execute(database: Database.Database, payload: Payload, context: UpgradeActContext): void;
}
/**
 * A domain of data acts: one planner and its act kinds. The plan stores the
 * domain's normalised decisions and its review under its `name`, and its acts
 * in the plan's act list, after the acts of every earlier domain of the
 * registry. A domain applies only from `minimumTarget` on.
 *
 * - `decisionKeys` are the operator's input keys this domain owns; `normalise`
 *   validates that input strictly (shape and bounds only, no database) and
 *   returns the stored form; `decisions` is the stored form's strict schema.
 * - `propose` is the single proposal pass. It reads the database at
 *   `context.schemaVersion` and must give the same result at the source schema
 *   and at the target inside the schema transaction. It returns the domain's
 *   acts in execution order and its review, or throws an `UpgradeError`
 *   refusal (a stop or an invalid decision). `prior` is the act list of an
 *   earlier plan whose generated values may be reused; with `fresh` false
 *   nothing may be generated, so a replay of a plan reproduces it or refuses.
 * - `describe` gives the operator's lines from the acts and the review at
 *   the plan's target (a later step may change what a line can promise); it
 *   carries no secret.
 */
export interface UpgradeActDomain<Decisions = unknown, Review = unknown> {
  readonly name: string;
  readonly minimumTarget: number;
  readonly decisionKeys: readonly string[];
  readonly decisions: z.ZodType<Decisions>;
  readonly review: z.ZodType<Review>;
  readonly kinds: ReadonlyArray<UpgradeActKind>;
  normalise(input: Record<string, unknown>): Decisions;
  propose(database: Database.Database, context: UpgradeProposalContext, decisions: Decisions, prior: readonly UpgradeAct[] | null, fresh: boolean): { acts: UpgradeAct[]; review: Review };
  describe(acts: readonly UpgradeAct[], review: Review, target: number): string[];
}

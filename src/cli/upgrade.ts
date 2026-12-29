import { basename, resolve } from "node:path";
import { AuthenticationProviderError, ProviderAdminError, providerAdminErrorBody } from "../server/modules/authentication";
import type { AppPaths } from "../server/paths";
import { isMaintenanceBackupCategory } from "../server/maintenance-backup-failure";
import { OWNER_CONTINUITY_NEXT_STEP, OWNER_CONTINUITY_OPENING_GUIDANCE, readBoundedJson, UPGRADE_PLAN_LIMITS, UpgradeError, UpgradeOwnerContinuityOpeningError, type UpgradeErrorCode, type UpgradeNextStep } from "../server/infrastructure/sqlite";
import { applyProjectIdRepair, applyUpgrade, inspectProjectIdImports, inspectProjectIdRepair, inspectUpgrade, inspectUpgradeProjectIds, type ProjectIdInspection, type UpgradeInspection } from "../server/bootstrap/upgrade-maintenance";
import { visibleOutput, type CliOutputStream } from "./output";

/*
 * The runners of the `upgrade` and `project-ids` commands, registered in
 * `src/cli/index.ts` before the generic start parsing; only that entry imports
 * them (`schema-entry-points.test.ts` guards this). No secret arguments, no
 * online fallback, offline only; they do not pass the ordinary admission check.
 *
 *   upgrade inspect [--decisions <file>]
 *   upgrade apply --expect <64 hex> --backup-dir <dir>
 *   project-ids inspect [--offset <N> --expect <64 hex>]
 *   project-ids inspect --mapping <file>
 *   project-ids apply --expect <64 hex> --backup-dir <dir>
 *   project-ids imports [--offset <N> --expect <64 hex>]
 *
 * Each also accepts `--data-dir` and `--state-dir` once each, which the caller
 * has already resolved into `paths`, as for `auth fence`.
 */

/** Largest decisions file read: the plan that stores the decisions has the same bound. */
export const UPGRADE_DECISIONS_FILE_BYTES = UPGRADE_PLAN_LIMITS.bytes;

export type UpgradeCliCommand =
  | { action: "inspect"; decisions?: string }
  | { action: "apply"; expect: string; backupDirectory: string };

const FLAGS: Readonly<Record<UpgradeCliCommand["action"], readonly string[]>> = {
  inspect: ["--decisions", "--data-dir", "--state-dir"],
  apply: ["--expect", "--backup-dir", "--data-dir", "--state-dir"],
};
/** One page of a `project-ids` listing: the first without both fields, a later one with `nextOffset` and `preflight` of an earlier page. */
export interface ProjectIdsPage { offset?: number; expect?: string }
export type ProjectIdsCliCommand =
  | { action: "inspect"; page: ProjectIdsPage }
  | { action: "inspect"; mapping: string }
  | { action: "apply"; expect: string; backupDirectory: string }
  | { action: "imports"; page: ProjectIdsPage };
const PROJECT_IDS_FLAGS: Readonly<Record<ProjectIdsCliCommand["action"], readonly string[]>> = {
  inspect: ["--mapping", "--offset", "--expect", "--data-dir", "--state-dir"],
  apply: ["--expect", "--backup-dir", "--data-dir", "--state-dir"],
  imports: ["--offset", "--expect", "--data-dir", "--state-dir"],
};
const HASH = /^[0-9a-f]{64}$/;
const invalid = () => new UpgradeError("upgrade_invalid_input", "upgrade inspect");
const invalidProjectIds = () => new UpgradeError("upgrade_invalid_input", "project-ids inspect");

/** The positionals and the flags of `args`, each flag one of `allowed`, given once with a value that is not itself a flag; anything else throws `refusal`. */
function splitArguments(args: readonly string[], allowed: readonly string[], refusal: () => UpgradeError): { positional: string[]; flags: Map<string, string> } {
  const positional: string[] = [], flags = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const item = args[index]!;
    if (!item.startsWith("-")) { positional.push(item); continue; }
    if (flags.has(item) || !allowed.includes(item)) throw refusal();
    const value = args[++index];
    if (value === undefined || value === "" || value.startsWith("--") || value.includes("\0")) throw refusal();
    flags.set(item, value);
  }
  return { positional, flags };
}

/**
 * Strict parsing, before any file, lock or database: `args` starts with
 * `upgrade`, then the action, then flags each given once with a value that is
 * not itself a flag. Anything else is `upgrade_invalid_input`.
 */
export function parseUpgradeArguments(args: readonly string[]): UpgradeCliCommand {
  const { positional, flags } = splitArguments(args, [...FLAGS.inspect, ...FLAGS.apply], invalid);
  if (positional.length !== 2 || positional[0] !== "upgrade" || (positional[1] !== "inspect" && positional[1] !== "apply")) throw invalid();
  const action = positional[1];
  if ([...flags.keys()].some(flag => !FLAGS[action].includes(flag))) throw invalid();
  if (action === "inspect") {
    const decisions = flags.get("--decisions");
    if (decisions !== undefined && !decisions.trim()) throw invalid();
    return decisions === undefined ? { action } : { action, decisions: resolve(decisions) };
  }
  const expect = flags.get("--expect"), directory = flags.get("--backup-dir");
  if (!expect || !HASH.test(expect)) throw invalid();
  // As `--backup-dir` of start and service install (migration-backup-options.ts): one non-blank directory, no NUL, made absolute.
  if (!directory?.trim()) throw invalid();
  return { action, expect, backupDirectory: resolve(directory) };
}

/**
 * Strict parsing of `project-ids`, as {@link parseUpgradeArguments}. The first
 * page of a listing takes neither continuation flag; a later one takes both:
 * `--offset` as a canonical positive decimal safe integer and `--expect` as
 * the preflight the first page printed. `--mapping` stands alone: it proposes
 * a repair and has no pages. Anything else is `upgrade_invalid_input`, whose
 * next step is `project-ids inspect`.
 */
export function parseProjectIdsArguments(args: readonly string[]): ProjectIdsCliCommand {
  const { positional, flags } = splitArguments(args, Object.values(PROJECT_IDS_FLAGS).flat(), invalidProjectIds);
  const action = positional[1];
  if (positional.length !== 2 || positional[0] !== "project-ids" || (action !== "inspect" && action !== "apply" && action !== "imports")) throw invalidProjectIds();
  if ([...flags.keys()].some(flag => !PROJECT_IDS_FLAGS[action].includes(flag))) throw invalidProjectIds();
  const offset = flags.get("--offset"), expect = flags.get("--expect");
  if (action === "apply") {
    const directory = flags.get("--backup-dir");
    if (!expect || !HASH.test(expect) || !directory?.trim()) throw invalidProjectIds();
    return { action, expect, backupDirectory: resolve(directory) };
  }
  const mapping = flags.get("--mapping");
  if (action === "inspect" && mapping !== undefined) {
    if (!mapping.trim() || offset !== undefined || expect !== undefined) throw invalidProjectIds();
    return { action, mapping: resolve(mapping) };
  }
  const listing = (page: ProjectIdsPage): ProjectIdsCliCommand => action === "inspect" ? { action: "inspect", page } : { action: "imports", page };
  if (offset === undefined && expect === undefined) return listing({});
  if (offset === undefined || expect === undefined || !/^[1-9][0-9]*$/.test(offset) || !Number.isSafeInteger(Number(offset)) || !HASH.test(expect)) throw invalidProjectIds();
  return listing({ offset: Number(offset), expect });
}

/**
 * The operator's decisions: a regular file (no symbolic link, directory, FIFO
 * or device; one swapped in after the check is refused without blocking), at most {@link UPGRADE_DECISIONS_FILE_BYTES}, UTF-8 JSON without
 * duplicate keys. Hard links are accepted: the file is only read. Its content
 * is checked by the act domains; any failure here is `upgrade_invalid_input`
 * and names neither the file nor its content.
 */
export function readUpgradeDecisions(file: string): unknown {
  try { return readBoundedJson(file, UPGRADE_DECISIONS_FILE_BYTES, false, true); } catch { throw invalid(); }
}

/**
 * What `upgrade inspect` prints: the status and, when an upgrade is needed, the plan's hash, decisions, operator lines and review; never the plan itself.
 * `projectIds` (Knowledge project IDs outside the contract grammar) follows in `upgrade_needed` and in `current`. When there are any in
 * `upgrade_needed`, the inspection has no plan, and so no hash, decisions, acts or review: its next step is `project-ids inspect`.
 */
export function upgradeInspectionOutput(inspection: UpgradeInspection) {
  const { state, nextStep, schemaVersion, target, preflight, marker, appliedPlan, planHash, decisions, acts, review, projectIds } = inspection;
  return { state, nextStep, schemaVersion, target, preflight, marker, appliedPlan,
    ...(planHash === undefined ? {} : { planHash, decisions, acts, review }), ...(projectIds === undefined ? {} : { projectIds }) };
}

/** What `project-ids inspect` prints without a mapping: exactly these fields of the inspection. */
export function projectIdInspectionOutput(inspection: ProjectIdInspection) {
  const { state, schemaVersion, target, preflight, totalProjects, listingLimitExceeded, offset, nextOffset, projectIds } = inspection;
  return { state, schemaVersion, target, preflight, totalProjects, listingLimitExceeded, offset, nextOffset, projectIds };
}

/**
 * The JSON text with the characters `JSON.stringify` leaves raw but a terminal
 * may act on or be misled by (DEL, C1 controls, line and paragraph separators,
 * bidirectional marks) written as `\uXXXX`. They occur only inside strings, so
 * the document parses back to the same values. Stored IDs reach the output as
 * strings; this keeps them inert on a terminal.
 */
export function terminalSafeJson(text: string): string {
  return text.replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * Runs `upgrade inspect` or `upgrade apply` and writes one JSON document.
 * Errors are thrown; the caller prints them with {@link upgradeErrorBody}.
 * `target` is for tests at an explicit lower target.
 */
export async function runUpgradeCommand(args: readonly string[], paths: AppPaths, write: (line: string) => void, options: { applicationVersion: string; target?: number }): Promise<void> {
  const command = parseUpgradeArguments(args);
  if (command.action === "inspect") {
    const decisions = command.decisions === undefined ? undefined : readUpgradeDecisions(command.decisions);
    write(terminalSafeJson(JSON.stringify(upgradeInspectionOutput(inspectUpgrade(paths, decisions, options.target)), null, 2)));
    return;
  }
  const result = await applyUpgrade(paths, { expect: command.expect }, { directory: command.backupDirectory, applicationVersion: options.applicationVersion }, options.target);
  write(JSON.stringify(result, null, 2));
}

/** What a finished `project-ids` command was: `replay` is an `apply` that found its repair already stored. */
export type ProjectIdsOutcome = ProjectIdsCliCommand["action"] | "replay";
/**
 * The fixed bodies of a finished command whose result did not reach the
 * operator. The generic failure body would be wrong for a repair that is
 * stored. Only `apply` says that this run committed, because only its returned
 * result proves it: a failure, an uncertain outcome included, is thrown and
 * keeps its own body and next step.
 */
const UNDELIVERED = Object.freeze({
  inspect: { error: "The command finished, but its result could not be delivered. No project ID was changed. Run the same command again.", nextStep: "project-ids inspect" },
  imports: { error: "The command finished, but its result could not be delivered. No import was run and nothing was changed. Run the same command again.", nextStep: "project-ids imports" },
  apply: { error: "The project ID repair is complete, but its result could not be delivered. Run the same command again: it changes nothing and confirms the repair.", nextStep: "project-ids apply", committed: true },
  replay: { error: "The project ID repair was already stored and this run changed nothing, but its result could not be delivered. Run the same command again.", nextStep: "project-ids apply" },
} as const) satisfies Readonly<Record<ProjectIdsOutcome, { error: string; nextStep: UpgradeNextStep; committed?: true }>>;
/** The name the composition generates for the backup of a project ID repair; as in `rehearsalReport`. */
const REPAIR_BACKUP = /^pre-project-id-repair-v\d{1,4}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Where the backup of this run is: its generated name, never its path. Any other name is withheld, and no other backup is pointed to in its place. */
function repairBackupText(backup: unknown): string {
  const name = typeof backup === "string" ? basename(backup) : "";
  return REPAIR_BACKUP.test(name) ? `The backup of this run is ${name} in the directory given with --backup-dir.`
    : "The name of this run's backup cannot be shown here; keep every backup in the directory given with --backup-dir.";
}
/** A finished `project-ids` command whose result could not be delivered. `backup` is the backup path of the `apply` that just succeeded; the other outcomes have none. */
export class ProjectIdsOutputError extends Error {
  constructor(readonly outcome: ProjectIdsOutcome, backup?: unknown) {
    super(outcome === "apply" ? `${UNDELIVERED.apply.error} ${repairBackupText(backup)}` : UNDELIVERED[outcome].error);
    this.name = "ProjectIdsOutputError";
  }
}
/** Writes the one result; `undelivered` is what to report when that fails, now or after the call. */
export type ProjectIdsWrite = (line: string, undelivered: ProjectIdsOutputError) => void;
export type ProjectIdsStream = CliOutputStream & { readonly writable?: boolean; on(event: "error", listener: () => void): unknown };

/**
 * The output of one `project-ids` command, on the stream `writeCliLine` would
 * choose. A write that fails at once throws `undelivered`. A closed pipe or a
 * full disk can fail later, as a stream error after the command returned: the
 * same body then goes to standard error. Without the listeners Node would end
 * the process with its own error text. They only set the exit code, so the
 * command always releases its locks.
 */
export function createProjectIdsOutput(stdout: ProjectIdsStream = process.stdout, stderr: ProjectIdsStream = process.stderr, fail: () => void = () => { process.exitCode = 1; }): ProjectIdsWrite {
  const target = visibleOutput(stdout, stderr) === stderr ? stderr : stdout;
  let pending: ProjectIdsOutputError | undefined;
  stdout.on("error", () => {
    fail();
    const undelivered = pending;
    pending = undefined;
    if (!undelivered || target !== stdout) return;
    try { stderr.write(`${JSON.stringify(upgradeErrorBody(undelivered))}\n`); } catch { /* Neither stream works: the exit code is what remains. */ }
  });
  stderr.on("error", fail);
  return (line, undelivered) => {
    if (target.writable === false) throw undelivered;
    pending = undelivered;
    try { target.write(`${line}\n`); } catch { pending = undefined; throw undelivered; }
  };
}

/**
 * Runs one `project-ids` command and writes one JSON document.
 *
 * - `inspect` lists the invalid IDs; it reads the database offline and changes
 *   nothing. With `--mapping` it checks the operator's mapping and stores the
 *   private repair plan that `apply` names by its hash.
 * - `apply` runs exactly that plan after a backup, or confirms a repair that
 *   is already stored. It is called once and never retried here.
 * - `imports` lists the recorded results of completed Hub imports. It runs no
 *   import.
 *
 * The composition returns only what may be printed. Errors are thrown; the
 * caller prints them with {@link upgradeErrorBody}. `target` is for tests at an
 * explicit lower target.
 */
export async function runProjectIdsCommand(args: readonly string[], paths: AppPaths, write: ProjectIdsWrite, options: { applicationVersion: string; target?: number }): Promise<void> {
  const command = parseProjectIdsArguments(args);
  let result: object, outcome: ProjectIdsOutcome = command.action, backup: string | null = null;
  if (command.action === "apply") {
    const applied = await applyProjectIdRepair(paths, { expect: command.expect }, { directory: command.backupDirectory, applicationVersion: options.applicationVersion }, options.target);
    if (applied.alreadyApplied) outcome = "replay"; else backup = applied.backup;
    result = applied;
  } else if (command.action === "imports") result = await inspectProjectIdImports(paths, command.page, options.target);
  else if ("mapping" in command) result = await inspectProjectIdRepair(paths, { mappingFile: command.mapping }, options.target);
  else result = projectIdInspectionOutput(inspectUpgradeProjectIds(paths, command.page, options.target));
  const line = terminalSafeJson(JSON.stringify(result, null, 2)), undelivered = new ProjectIdsOutputError(outcome, backup);
  try { write(line, undelivered); } catch { throw undelivered; }
}

/** The fixed body of a failure no known error type describes. */
export const UPGRADE_FAILED = Object.freeze({
  code: "upgrade_failed", error: "The upgrade command failed. Nothing about the cause is reported; run upgrade inspect before another attempt.", nextStep: "upgrade inspect",
} as const);

/**
 * The fixed body when step 57's `owner continuity` or `owner session`
 * invariant refuses the upgrade's own opening of the database
 * ({@link UpgradeOwnerContinuityOpeningError}), before any plan, backup,
 * witness or write: the same code as {@link UPGRADE_FAILED}, with
 * the reviewed-migration guidance and next step in place of another `upgrade
 * inspect`, which would open the database and be refused the same way.
 */
export const UPGRADE_OWNER_CONTINUITY_OPENING_FAILED = Object.freeze({
  code: "upgrade_failed", error: OWNER_CONTINUITY_OPENING_GUIDANCE, nextStep: OWNER_CONTINUITY_NEXT_STEP,
} as const);

/** The refusals of a failed backup, the only bodies with a `backupCategory`. */
const BACKUP_FAILURES: ReadonlySet<UpgradeErrorCode> = new Set(["upgrade_backup_failed", "project_ids_backup_failed"]);

/**
 * The JSON error body of a thrown error. An `UpgradeError` gives its code,
 * message and next step, with its state, `committed: true` and bounded row
 * details when it has them; a failed backup before the upgrade or the project
 * ID repair adds `backupCategory`, one of a closed list, and never its cause.
 * A finished `project-ids` command without its output gives the fixed body of
 * its outcome, and for a repair the generated name of its backup
 * ({@link ProjectIdsOutputError}). The owner
 * continuity refusal of the opening gives
 * {@link UPGRADE_OWNER_CONTINUITY_OPENING_FAILED}; fence and provider errors
 * give the fixed body of `providerAdminErrorBody`; anything else is
 * {@link UPGRADE_FAILED}. No body carries a library message, path, secret or
 * file content: every message is fixed text, apart from that name, and details
 * hold IDs only.
 */
export function upgradeErrorBody(error: unknown): Record<string, unknown> {
  if (error instanceof UpgradeError) {
    // An own data property, read once: a getter is never invoked and an inherited value is no category.
    const backupCategory: unknown = Object.getOwnPropertyDescriptor(error, "backupCategory")?.value;
    return { code: error.code, error: error.message, nextStep: error.nextStep, ...(error.state ? { state: error.state } : {}),
      ...(error.committed ? { committed: true as const } : {}), ...(error.details ? { details: error.details } : {}),
      ...(BACKUP_FAILURES.has(error.code) && isMaintenanceBackupCategory(backupCategory) ? { backupCategory } : {}) };
  }
  if (error instanceof ProjectIdsOutputError) return { code: "project_ids_output_unavailable", ...UNDELIVERED[error.outcome], error: error.message };
  if (error instanceof UpgradeOwnerContinuityOpeningError) return { ...UPGRADE_OWNER_CONTINUITY_OPENING_FAILED };
  if (error instanceof AuthenticationProviderError || error instanceof ProviderAdminError) return providerAdminErrorBody(error);
  return { ...UPGRADE_FAILED };
}

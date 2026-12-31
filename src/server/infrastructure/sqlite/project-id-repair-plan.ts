import { createHash } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { syncDirectory } from "../../private-storage";
import { readBoundedJson } from "./backup-validation";
import { maintenancePlanPath, readMaintenancePlan, replaceMaintenancePlan } from "./maintenance-plan-file";
import { SECURITY_FENCE_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { canonicalJson, UPGRADE_PLAN_LIMITS } from "./upgrade-contract";
import { PROJECT_ID_GRAMMAR } from "./upgrade-project-ids";

/**
 * The operator's mapping file and the private plan file of the offline repair
 * of Knowledge project IDs outside the contract grammar. Storage only: nothing
 * here opens a database, compares the mapping with stored projects or runs a
 * repair. The plan has its own directory, kind and format, so neither the
 * upgrade nor the repair can execute the other's plan, by file or by hash.
 */

export type ProjectIdRepairPlanRefusal =
  | "mapping_unreadable" | "mapping_malformed" | "mapping_empty" | "mapping_bounds"
  | "mapping_from_invalid" | "mapping_to_invalid" | "mapping_from_duplicate" | "mapping_to_duplicate"
  | "plan_missing" | "plan_invalid" | "plan_bounds" | "plan_storage";
const MESSAGES: Readonly<Record<ProjectIdRepairPlanRefusal, string>> = {
  mapping_unreadable: "The mapping file is not a regular file of UTF-8 JSON within the size limit and without duplicate keys.",
  mapping_malformed: "The mapping is not of the form {\"format\":1,\"projects\":[{\"from\":\"...\",\"to\":\"...\"}]}.",
  mapping_empty: "The mapping names no project.",
  mapping_bounds: "The mapping names more projects than one plan can hold.",
  mapping_from_invalid: "A mapping's old ID is not 1 to 160 UTF-16 units of well-formed text outside the contract grammar.",
  mapping_to_invalid: "A mapping's new ID does not match the contract grammar.",
  mapping_from_duplicate: "The mapping names an old ID more than once.",
  mapping_to_duplicate: "The mapping gives a new ID to more than one project.",
  plan_missing: "No project ID repair plan exists for this database.",
  plan_invalid: "The project ID repair plan is unreadable, malformed or of another kind or format.",
  plan_bounds: "The project ID repair plan would exceed its limits; it is refused, never truncated.",
  plan_storage: "The project ID repair plan could not be written: its directory is unsafe or holds unexpected entries, or the write failed.",
};

/**
 * Every refusal of this module: a fixed category and message, never a stored
 * ID, a path or a library's text. `entry` is the zero-based position in the
 * mapping's `projects` when one entry is at fault.
 */
export class ProjectIdRepairPlanError extends Error {
  constructor(readonly category: ProjectIdRepairPlanRefusal, readonly entry?: number) {
    super(`${category}: ${MESSAGES[category]}`);
    this.name = "ProjectIdRepairPlanError";
  }
}
function refuse(category: ProjectIdRepairPlanRefusal, entry?: number): never { throw new ProjectIdRepairPlanError(category, entry); }

/**
 * The upgrade plan's bounds. `mappings` bounds memory, not the installation: it
 * is far above the 1000 projects `project.create` allows, which older writers
 * did not enforce. `reviewDepth` is the nesting left inside the envelope and the payload.
 */
export const PROJECT_ID_REPAIR_PLAN_LIMITS = {
  bytes: UPGRADE_PLAN_LIMITS.bytes, mappings: UPGRADE_PLAN_LIMITS.acts, reviewDepth: UPGRADE_PLAN_LIMITS.depth - 2, fromUnits: 160,
} as const;

/** One project's exact stored ID and the ID it gets. */
export interface ProjectIdMapping { readonly from: string; readonly to: string }

/** A plain object with exactly `keys`. */
function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

/**
 * The checked pairs, frozen, in ascending byte order of `from` (the order of
 * SQLite's BINARY collation, which differs from JavaScript's string order).
 * An old ID is taken exactly as given: never trimmed, normalised or cut at
 * U+0000. Text with a lone surrogate has no UTF-8 encoding and is refused, as
 * its replacement would name another ID. A `to` cannot equal a `from`: one
 * matches the grammar, the other does not.
 */
function mappings(projects: unknown): readonly ProjectIdMapping[] {
  if (!Array.isArray(projects)) return refuse("mapping_malformed");
  if (projects.length === 0) return refuse("mapping_empty");
  if (projects.length > PROJECT_ID_REPAIR_PLAN_LIMITS.mappings) return refuse("mapping_bounds");
  const olds = new Set<string>(), news = new Set<string>();
  const entries: Array<{ bytes: Buffer; pair: ProjectIdMapping }> = [];
  for (let index = 0; index < projects.length; index++) {
    const entry: unknown = projects[index];
    if (!record(entry, ["from", "to"])) return refuse("mapping_malformed", index);
    const { from, to } = entry;
    if (typeof from !== "string" || typeof to !== "string") return refuse("mapping_malformed", index);
    if (from.length === 0 || from.length > PROJECT_ID_REPAIR_PLAN_LIMITS.fromUnits || PROJECT_ID_GRAMMAR.test(from)) return refuse("mapping_from_invalid", index);
    const bytes = Buffer.from(from, "utf8");
    if (bytes.toString("utf8") !== from) return refuse("mapping_from_invalid", index);
    if (!PROJECT_ID_GRAMMAR.test(to)) return refuse("mapping_to_invalid", index);
    if (olds.has(from)) return refuse("mapping_from_duplicate", index);
    if (news.has(to)) return refuse("mapping_to_duplicate", index);
    olds.add(from); news.add(to);
    entries.push({ bytes, pair: Object.freeze({ from, to }) });
  }
  return Object.freeze(entries.sort((a, b) => Buffer.compare(a.bytes, b.bytes)).map(entry => entry.pair));
}

/** Validates the operator's mapping, `{"format":1,"projects":[{"from","to"}]}`, and returns its pairs in byte order of `from`. */
export function parseProjectIdMapping(value: unknown): readonly ProjectIdMapping[] {
  if (!record(value, ["format", "projects"]) || value.format !== 1) return refuse("mapping_malformed");
  return mappings(value.projects);
}

/**
 * Reads and validates the operator's mapping file with the reader of the
 * upgrade's decisions file: a regular file (its own name is never followed as
 * a link; a FIFO or device is refused without blocking), bounded, valid UTF-8,
 * no duplicate key. It is only read and holds no secret, so it need not be
 * private and may be a hard link.
 */
export function readProjectIdMappingFile(file: string): readonly ProjectIdMapping[] {
  let value: unknown;
  try { value = readBoundedJson(file, PROJECT_ID_REPAIR_PLAN_LIMITS.bytes, false, true); } catch { return refuse("mapping_unreadable"); }
  return parseProjectIdMapping(value);
}

export const PROJECT_ID_REPAIR_PLAN_KIND = "worktree-control/project-id-repair-plan";
export const PROJECT_ID_REPAIR_PLAN_FORMAT = 1;
export interface ProjectIdRepairPlan {
  readonly kind: typeof PROJECT_ID_REPAIR_PLAN_KIND;
  readonly format: typeof PROJECT_ID_REPAIR_PLAN_FORMAT;
  /** `securityFenceBinding` of the canonical database path. */
  readonly binding: string;
  /** `security_checkpoint.installation` of the database. */
  readonly installation: string;
  /** `SecurityFence.preflight` over the database, its WAL and the witness at inspect. */
  readonly base: string;
  /** The schema the repair reads and keeps: the released 49 or the supported version. */
  readonly schema: number;
  /** As {@link parseProjectIdMapping} returns them. */
  readonly mappings: readonly ProjectIdMapping[];
  /**
   * What the operator approves with the hash: the coordinator's counts and
   * digests. Opaque here; before use the coordinator recomputes it and
   * compares it with {@link projectIdRepairReviewMatches}.
   */
  readonly review: Readonly<Record<string, unknown>>;
}
const PLAN_FIELDS = ["kind", "format", "binding", "installation", "base", "schema", "mappings", "review"] as const;
const isHash = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/**
 * The canonical JSON of a review: a plain object of strings, safe integers,
 * booleans, null, arrays and plain objects. Size and nesting are bounded
 * before anything is serialised, so a cycle or a repeatedly shared value ends
 * at a bound.
 */
function canonicalReview(review: unknown): string {
  let budget: number = PROJECT_ID_REPAIR_PLAN_LIMITS.bytes;
  const spend = (units: number) => { budget -= units; if (budget < 0) refuse("plan_bounds"); };
  const visit = (value: unknown, depth: number): void => {
    spend(typeof value === "string" ? value.length + 2 : 1);
    if (typeof value !== "object" || value === null) return;
    if (depth > PROJECT_ID_REPAIR_PLAN_LIMITS.reviewDepth) refuse("plan_bounds");
    if (Array.isArray(value)) {
      if (value.length > budget) refuse("plan_bounds");
      for (const item of value) visit(item, depth + 1);
      // A hole or a named property has no place in JSON.
      if (Object.keys(value).length !== value.length) refuse("plan_invalid");
      return;
    }
    const entries = Object.entries(value);
    if (Reflect.ownKeys(value).length !== entries.length) refuse("plan_invalid");
    for (const [key, item] of entries) { spend(key.length); visit(item, depth + 1); }
  };
  if (typeof review !== "object" || review === null || Array.isArray(review)) return refuse("plan_invalid");
  visit(review, 1);
  try { return canonicalJson(review); } catch { return refuse("plan_invalid"); }
}

/**
 * Validates a plan and returns a copy detached from `value`: exactly the
 * plan's fields, its mappings valid and already in their one order, its
 * review canonical.
 */
export function parseProjectIdRepairPlan(value: unknown): ProjectIdRepairPlan {
  if (!record(value, PLAN_FIELDS)) return refuse("plan_invalid");
  const { kind, format, binding, installation, base, schema, mappings: pairs, review } = value;
  if (kind !== PROJECT_ID_REPAIR_PLAN_KIND || format !== PROJECT_ID_REPAIR_PLAN_FORMAT || !isHash(binding) || !isHash(installation) || !isHash(base)
    || typeof schema !== "number" || (schema !== SECURITY_FENCE_SCHEMA_VERSION && schema !== SUPPORTED_SCHEMA_VERSION)) return refuse("plan_invalid");
  let sorted: readonly ProjectIdMapping[];
  try { sorted = mappings(pairs); } catch (error) {
    return refuse(error instanceof ProjectIdRepairPlanError && error.category === "mapping_bounds" ? "plan_bounds" : "plan_invalid");
  }
  if (sorted.some((pair, index) => pair.from !== (pairs as readonly ProjectIdMapping[])[index].from)) return refuse("plan_invalid");
  return { kind: PROJECT_ID_REPAIR_PLAN_KIND, format: PROJECT_ID_REPAIR_PLAN_FORMAT, binding, installation, base, schema, mappings: sorted,
    review: JSON.parse(canonicalReview(review)) as Record<string, unknown> };
}

/** The one spelling of a validated plan's envelope, and the plan's hash: SHA-256 (lowercase hex) of the UTF-8 bytes of its canonical JSON. */
function sealed(plan: ProjectIdRepairPlan): { hash: string; envelope: { payload: unknown; sha256: string }; bytes: Buffer } {
  const canonical = canonicalJson(plan), hash = createHash("sha256").update(canonical, "utf8").digest("hex");
  const envelope = { payload: JSON.parse(canonical) as unknown, sha256: hash };
  return { hash, envelope, bytes: Buffer.from(JSON.stringify(envelope), "utf8") };
}

/** The hash the operator passes to the repair. It covers every field, the kind included. */
export function projectIdRepairPlanHash(plan: ProjectIdRepairPlan): string { return sealed(parseProjectIdRepairPlan(plan)).hash; }

/** Whether a recomputed review is, in canonical JSON, byte for byte the one the plan carries. A review no plan could hold is refused. */
export function projectIdRepairReviewMatches(plan: ProjectIdRepairPlan, recomputed: unknown): boolean {
  return canonicalReview(recomputed) === canonicalReview(plan.review);
}

/** The repair's own private directory beside the canonical database path; the upgrade's and the fence's refuse other entries. */
export const projectIdRepairPlanRoot = (database: string) => `${database}.project-ids`;
export const projectIdRepairPlanPath = (database: string) => maintenancePlanPath(projectIdRepairPlanRoot(database));

/** Replaces the plan durably and returns its hash. Every failure is a refusal of this module. */
export function writeProjectIdRepairPlan(database: string, plan: ProjectIdRepairPlan): string {
  const { hash, envelope, bytes } = sealed(parseProjectIdRepairPlan(plan));
  if (bytes.length > PROJECT_ID_REPAIR_PLAN_LIMITS.bytes) return refuse("plan_bounds");
  try { replaceMaintenancePlan(projectIdRepairPlanRoot(database), envelope, () => refuse("plan_storage")); } catch { return refuse("plan_storage"); }
  return hash;
}

/**
 * Reads the plan: private, bounded, never through a link, and exactly the
 * bytes {@link writeProjectIdRepairPlan} writes for it, so no other spelling of
 * the same values (whitespace, key order, number form, a byte order mark) and
 * no other recorded hash is accepted.
 */
export function readProjectIdRepairPlan(database: string): { plan: ProjectIdRepairPlan; hash: string } {
  const stored = readMaintenancePlan(projectIdRepairPlanRoot(database), { missing: () => refuse("plan_missing"), invalid: () => refuse("plan_invalid") });
  const plan = parseProjectIdRepairPlan(stored.payload), { hash, bytes } = sealed(plan);
  if (!stored.bytes.equals(bytes)) return refuse("plan_invalid");
  return { plan, hash };
}

/** Read-only: true only when no entry of any kind exists at the plan's path. What a replay reports as `planRemoved`. */
export function projectIdRepairPlanAbsent(database: string): boolean {
  try { lstatSync(projectIdRepairPlanPath(database)); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/**
 * Removes the executed plan, and only that one: a file that is not a valid
 * plan with hash `executed`, or that changed while it was checked, stays.
 * Never throws. True when the plan is absent afterwards; false when an entry
 * remains or its removal could not be made durable. The caller holds the
 * controller and database locks: the last check and the removal are two system
 * calls, and only this user can write to the directory between them.
 */
export function removeProjectIdRepairPlan(database: string, executed: string): boolean {
  const path = projectIdRepairPlanPath(database);
  try {
    if (projectIdRepairPlanAbsent(database)) return true;
    const before = lstatSync(path, { bigint: true });
    if (readProjectIdRepairPlan(database).hash !== executed) return false;
    const after = lstatSync(path, { bigint: true });
    if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.ctimeNs !== before.ctimeNs) return false;
    unlinkSync(path);
    syncDirectory(projectIdRepairPlanRoot(database));
    return projectIdRepairPlanAbsent(database);
  } catch { return false; }
}

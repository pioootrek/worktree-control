import type { LiveChange } from "@/features/events/live-changes";
import type { ReadFailure } from "@/features/projects/project-management-model";
import type { SystemMutationId } from "@/shared/contracts/system-operations";

/** The registrations a read covers: named ones, or every shown one. */
export type Scope = "all" | ReadonlySet<string>;

/**
 * What the installation dashboard still has to read. A list or detail read also completes itself: a registration not
 * shown before is read in full, and one whose summary changed gets its detail read again.
 */
export interface RefreshPlan {
  /** `session.describe` and `project.list`. */
  list: boolean;
  /** `project.status` of the registrations' projects. */
  details: Scope;
  /** `config.read`. */
  configuration: Scope;
  /** `project.worktrees`: a Git scan. Never asked for by a regained focus, a timer or a log line. */
  worktrees: Scope;
  /** `test_preset.list`: a scan as well. */
  presets: Scope;
  storage: Scope;
  godotWeb: Scope;
  /** `test_run.history_list`. */
  runs: Scope;
  queue: boolean;
  capacity: boolean;
  mcp: boolean;
}

const NONE: ReadonlySet<string> = new Set();
export const NOTHING: RefreshPlan = Object.freeze({
  list: false, details: NONE, configuration: NONE, worktrees: NONE, presets: NONE, storage: NONE, godotWeb: NONE, runs: NONE, queue: false, capacity: false, mcp: false,
});
/** A new session, and changes that may have been missed. */
export const EVERYTHING: RefreshPlan = Object.freeze({
  list: true, details: "all", configuration: "all", worktrees: "all", presets: "all", storage: "all", godotWeb: "all", runs: "all", queue: true, capacity: true, mcp: true,
});
/** A regained focus: the lists and details, never a Git scan. */
export const ON_FOCUS: Partial<RefreshPlan> = Object.freeze({ list: true, details: "all", configuration: "all", runs: "all", queue: true, capacity: true, mcp: true });

export const scopeSize = (scope: Scope): number => (scope === "all" ? Infinity : scope.size);
export const covers = (scope: Scope, id: string): boolean => scope === "all" || scope.has(id);
export const union = (a: Scope, b: Scope): Scope => (a === "all" || b === "all" ? "all" : new Set([...a, ...b]));

/** The first and the longest wait before what a passing failure left unread is read again. */
export const RETRY_FIRST_MS = 15_000;
export const RETRY_MAX_MS = 60_000;

/**
 * Whether a read failed for a reason that passes by itself: a busy or unavailable controller, not a refusal or a
 * broken answer. A lost connection is not one of them; it ends the event stream too, and its return reads everything.
 */
export const passing = (read: { ok: true } | { ok: false; failure: ReadFailure } | null | undefined): boolean =>
  read?.ok === false && (read.failure === "busy" || read.failure === "unavailable");

const SCOPES = ["details", "configuration", "worktrees", "presets", "storage", "godotWeb", "runs"] as const;
const FLAGS = ["list", "queue", "capacity", "mcp"] as const;

export function mergePlan(plan: RefreshPlan, request: Partial<RefreshPlan>): RefreshPlan {
  const merged = { ...plan };
  for (const key of FLAGS) merged[key] = plan[key] || request[key] === true;
  for (const key of SCOPES) merged[key] = union(plan[key], request[key] ?? NONE);
  return merged;
}

export const isIdle = (plan: RefreshPlan): boolean => FLAGS.every(key => !plan[key]) && SCOPES.every(key => scopeSize(plan[key]) === 0);

/** What an event reads: only what it names. */
export function planFor({ kinds, registrationIds }: LiveChange): Partial<RefreshPlan> {
  const scope: Scope = registrationIds.length === 0 ? "all" : new Set(registrationIds);
  let plan = NOTHING;
  for (const kind of kinds) {
    switch (kind) {
      case "runtime": plan = mergePlan(plan, { details: scope, godotWeb: scope, capacity: true }); break;
      // The log view follows the feed itself.
      case "logs": break;
      case "tests": plan = mergePlan(plan, { runs: scope, queue: true }); break;
      case "storage": plan = mergePlan(plan, { storage: scope }); break;
      case "controller": plan = mergePlan(plan, { queue: true, capacity: true, mcp: true }); break;
      case "reservation": plan = mergePlan(plan, { list: true, details: scope }); break;
      case "topology": case "metadata":
        // Without a name the registry itself changed: a project came, went or lost a registration. The list says it, and a
        // registration not shown before is read in full; nothing about the worktrees of the others changed.
        if (kind === "topology" && scope === "all") { plan = mergePlan(plan, { list: true, details: "all" }); break; }
        plan = mergePlan(plan, { list: true, details: scope, configuration: scope, worktrees: scope, presets: scope, godotWeb: scope });
        break;
    }
  }
  return plan;
}

/** What a system request of this session changed. */
export function planAfter(operation: SystemMutationId, registrationId: string | null): Partial<RefreshPlan> {
  const scope: Scope = registrationId === null ? "all" : new Set([registrationId]);
  switch (operation) {
    case "capacity.set": return { capacity: true };
    case "storage.refresh": case "storage.cache_delete": return { storage: scope };
    case "godot_web.rebuild": return { godotWeb: scope };
    case "godot_web.configure": return { details: scope, configuration: scope, presets: scope, godotWeb: scope };
  }
}

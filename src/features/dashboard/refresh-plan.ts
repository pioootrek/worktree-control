import type { LiveChange } from "@/features/events/live-changes";
import type { ReadFailure } from "@/features/projects/project-management-model";
import type { SystemMutationId } from "@/shared/contracts/system-operations";
import { ALL_PROJECTS, type ProjectSection } from "./project-navigation";
import type { ProjectPermission, SessionAccess } from "./session-access";

/** The registrations a read covers: named ones, or every shown one. */
export type Scope = "all" | ReadonlySet<string>;

/**
 * What the workspace still has to read. A list or detail read also completes itself: a registration not shown before is
 * read in full, and one whose summary changed gets its detail read again. A plan says what is no longer current;
 * `permit` and `within` say what of it is read now: only what the session may read and the open view shows.
 */
export interface RefreshPlan {
  /** `session.describe` and `project.list`. */
  list: boolean;
  /** `project.status` of the registrations' projects. */
  details: Scope;
  /** `config.read`. */
  configuration: Scope;
  /** `project.worktrees`: a Git scan, asked for by the user. No event, regained focus or timer asks for one here. */
  worktrees: Scope;
  /** `test_preset.list`: a scan as well, read while a form shows the presets. */
  presets: Scope;
  /** The worktrees and presets discovered before may have changed: marked, and scanned by the rules of `scansFor`. */
  outdated: Scope;
  storage: Scope;
  godotWeb: Scope;
  /** `test_run.history_list`. */
  runs: Scope;
  queue: boolean;
  capacity: boolean;
  mcp: boolean;
  /** The open view or its selection changed: what it shows and nobody read yet is read. */
  opened: boolean;
}

const NONE: ReadonlySet<string> = new Set();
export const NOTHING: RefreshPlan = Object.freeze({
  list: false, details: NONE, configuration: NONE, worktrees: NONE, presets: NONE, outdated: NONE, storage: NONE, godotWeb: NONE, runs: NONE,
  queue: false, capacity: false, mcp: false, opened: false,
});
/** A new session: everything is unread. What was never discovered counts as outdated. */
export const EVERYTHING: RefreshPlan = Object.freeze({
  list: true, details: "all", configuration: "all", worktrees: NONE, presets: NONE, outdated: "all", storage: "all", godotWeb: "all", runs: "all",
  queue: true, capacity: true, mcp: true, opened: false,
});
/**
 * The stream opened, so changes before it may have been missed. `scanned` are the registrations discovered so far: a
 * scan that has not started yet will see every change, and it reads the sizes of the trees it finds.
 */
export const afterGap = (scanned: Iterable<string>): RefreshPlan => {
  const discovered = new Set(scanned);
  return { ...EVERYTHING, outdated: discovered, storage: discovered };
};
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

const SCOPES = ["details", "configuration", "worktrees", "presets", "outdated", "storage", "godotWeb", "runs"] as const;
const FLAGS = ["list", "queue", "capacity", "mcp", "opened"] as const;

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
        plan = mergePlan(plan, { list: true, details: scope, configuration: scope, outdated: scope, godotWeb: scope });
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

// What is read now ------------------------------------------------------------------------------------------------------

/** What the page shows, so that only this is read. */
export interface Demand {
  section: ProjectSection;
  /** "All projects"; otherwise the selected registration. */
  all: boolean;
  /** Not listed (or null): the first listed one is shown. */
  selected: string | null;
  /** The registration whose test form is open: it shows the configuration and the presets. */
  testForm: string | null;
}

/** What is on screen of the listed `ids`: the first of the `wanted` choices that is listed. */
export function selectionOf(wanted: readonly string[], ids: readonly string[]): Pick<Demand, "all" | "selected"> {
  const found = wanted.find(id => id === ALL_PROJECTS || ids.includes(id)) ?? null;
  return found === ALL_PROJECTS ? { all: true, selected: null } : { all: false, selected: found };
}

/** The registrations the open view shows, of the listed `ids`. */
export function shownOf({ all, selected }: Pick<Demand, "all" | "selected">, ids: readonly string[]): readonly string[] {
  if (all) return ids;
  return selected !== null && ids.includes(selected) ? [selected] : ids.slice(0, 1);
}

/** What each view shows of its registrations beside the list and the details, which every view needs. */
const VIEW_READS: Record<ProjectSection, ReadonlyArray<"configuration" | "storage" | "godotWeb" | "runs">> = {
  worktrees: ["configuration", "storage", "godotWeb"],
  tests: ["runs"],
  analysis: [],
  resources: ["configuration", "storage", "runs"],
  logs: ["configuration"],
  // One registration at a time: with "All projects" the view asks for a choice.
  configuration: ["configuration", "godotWeb"],
  knowledge: [],
  vault: [],
  exports: [],
  backups: [],
  workers: [],
  system: [],
  accounts: [],
  roles: [],
  security: [],
};

/** A plan whose scopes name listed registrations. */
export type ListedPlan = { [K in keyof RefreshPlan]: RefreshPlan[K] extends boolean ? boolean : ReadonlySet<string> };
type ScopeKey = (typeof SCOPES)[number];

function eachScope<P extends RefreshPlan>(plan: P, change: (scope: P[ScopeKey], key: ScopeKey) => ReadonlySet<string>): ListedPlan {
  const { list, queue, capacity, mcp, opened } = plan;
  return {
    list, queue, capacity, mcp, opened,
    details: change(plan.details, "details"), configuration: change(plan.configuration, "configuration"),
    worktrees: change(plan.worktrees, "worktrees"), presets: change(plan.presets, "presets"), outdated: change(plan.outdated, "outdated"),
    storage: change(plan.storage, "storage"), godotWeb: change(plan.godotWeb, "godotWeb"), runs: change(plan.runs, "runs"),
  };
}
const NOBODY: ReadonlySet<string> = new Set();
/** `plan` for the listed `ids` alone; nothing of the `added` ones, not shown before, was read yet. */
const forListed = (plan: RefreshPlan, ids: readonly string[], added = NOBODY): ListedPlan =>
  eachScope(plan, (scope, key) => new Set(ids.filter(id => covers(scope, id) || (added.has(id) && key !== "worktrees" && key !== "presets"))));

/** What each per-registration read needs of the registration's project. */
const NEEDS = {
  details: "project:read", configuration: "config:read", worktrees: "project:read", presets: "tests:read", outdated: "project:read",
  storage: "storage:read", godotWeb: "project:read", runs: "tests:read",
} as const satisfies Record<ScopeKey, ProjectPermission>;

/** `plan` without the reads the session may not make. An unknown permission keeps the read: the controller decides. */
export function permit(plan: ListedPlan, access: SessionAccess): ListedPlan {
  return {
    ...eachScope(plan, (scope, key) => new Set([...scope].filter(id => access.project(id, NEEDS[key]) !== "denied"))),
    ...permittedFlags(plan, access),
  };
}
/** The reads about the installation that the session may make. Without `capacity:read` the counts alone are read. */
export function permittedFlags(plan: Pick<RefreshPlan, "queue" | "capacity" | "mcp">, access: SessionAccess): Pick<RefreshPlan, "queue" | "capacity" | "mcp"> {
  const anyProject = access.any("project:read") !== "denied";
  return {
    queue: plan.queue && anyProject,
    capacity: plan.capacity && (anyProject || access.installation("capacity:read") !== "denied"),
    mcp: plan.mcp && access.installation("diagnostics:read") !== "denied",
  };
}

/** The part of `plan` that the page shows. A scan the user asked for runs wherever it was asked for. */
export function within(plan: ListedPlan, demand: Demand, ids: readonly string[]): ListedPlan {
  const shown = new Set(demand.all && demand.section === "configuration" ? [] : shownOf(demand, ids));
  const reads = VIEW_READS[demand.section];
  return eachScope(plan, (scope, key) => {
    if (key === "details" || key === "worktrees" || key === "outdated") return scope;
    // The view of all projects shows no Godot preview.
    const inView = key !== "presets" && reads.includes(key) && !(key === "godotWeb" && demand.all);
    const inForm = key === "presets" || key === "configuration";
    return new Set([...scope].filter(id => (inView && shown.has(id)) || (inForm && id === demand.testForm)));
  });
}

/** What of `plan` stays unread once `read` was read. */
function without(plan: ListedPlan, read: ListedPlan): ListedPlan {
  const left = eachScope(plan, (scope, key) => new Set([...scope].filter(id => !read[key].has(id))));
  for (const key of FLAGS) left[key] = plan[key] && !read[key];
  return left;
}

/** The views that compare what they show with the worktrees of the selected registration. */
const SCANNING_VIEWS: ReadonlySet<ProjectSection> = new Set(["worktrees", "tests", "resources"]);

/** The registrations whose worktree list the open view reads by itself: with "All projects" only Worktrees does. */
export function scannedIn(demand: Pick<Demand, "section" | "all" | "selected">, ids: readonly string[]): readonly string[] {
  const scans = demand.all ? demand.section === "worktrees" : SCANNING_VIEWS.has(demand.section);
  return scans ? shownOf(demand, ids) : [];
}

/** An event may start one scan of a registration in this time. */
export const SCAN_INTERVAL_MS = 60_000;

/**
 * Which outdated worktree lists the open view scans now, and how long until the next one may be scanned. A list never
 * read, and one the user just opened, is scanned at once. An event scans only the selected registration, once in
 * `SCAN_INTERVAL_MS`. "All projects" scans when Worktrees opens, never because of an event or in another view.
 */
export function scansFor(outdated: ReadonlySet<string>, demand: Demand, ids: readonly string[], { opened, scannedAt, now }: {
  opened: boolean; scannedAt: ReadonlyMap<string, number>; now: number;
}): { scan: ReadonlySet<string>; wait: number | null } {
  const scan = new Set<string>();
  let wait: number | null = null;
  for (const id of scannedIn(demand, ids)) {
    if (!outdated.has(id)) continue;
    const last = scannedAt.get(id);
    const left = opened || last === undefined ? 0 : last + SCAN_INTERVAL_MS - now;
    if (left <= 0 && (opened || last === undefined || !demand.all)) scan.add(id);
    else if (!demand.all) wait = left;
  }
  return { scan, wait };
}

/**
 * Splits what is not current (`plan`, and what earlier passes left `unread`) into what this pass reads and what waits
 * until a view shows it or the session may read it. `wait` is the time after which an outdated list may be scanned.
 */
export function nextReads(plan: RefreshPlan, unread: ListedPlan, { access, demand, ids, added, scannedAt, now }: {
  access: SessionAccess; demand: Demand; ids: readonly string[]; added: ReadonlySet<string>; scannedAt: ReadonlyMap<string, number>; now: number;
}): { read: ListedPlan; unread: ListedPlan; wait: number | null } {
  const fresh = forListed(plan, ids, added);
  // An outdated list says the same of the presets, which only a form that opens reads.
  const old = forListed({ ...unread, presets: union(unread.presets, fresh.outdated) }, ids);
  const all = forListed(mergePlan(fresh, old), ids);
  const permitted = permit(plan.opened ? all : { ...all, presets: fresh.presets }, access);
  const { scan, wait } = scansFor(permitted.outdated, demand, ids, { opened: plan.opened, scannedAt, now });
  const read = { ...within(permitted, demand, ids), worktrees: new Set([...permitted.worktrees, ...scan]) };
  // What the session may not read is cleared from the page, so it is unread again, also when it was read before.
  const every = forListed({ ...EVERYTHING, presets: "all" }, ids);
  const refused = without(every, permit(every, access));
  return { read, unread: forListed(mergePlan(without(all, { ...read, outdated: read.worktrees }), refused), ids), wait };
}
/** Nothing is waiting. */
export const NOTHING_UNREAD: ListedPlan = forListed(NOTHING, []);

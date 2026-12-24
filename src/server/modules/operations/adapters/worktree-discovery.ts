import { GitCommandCapacityError, type GitCommandPriority } from "@/server/git-worktrees";
import { OperationError } from "../errors";
import {
  PROJECT_WORKTREES_TIMEOUT_MS, type RepositoryDiscovery, type WorktreeDiscoveryOptions, type WorktreeDiscoveryPort, type WorktreeFact,
} from "../project-reads";

interface WorktreeGitOptions { signal: AbortSignal; priority?: GitCommandPriority }

/**
 * The reads of the controller's Git reader (`SystemGitWorktreeReader`)
 * that discovery needs, run through its one Git command admission. A signal
 * leaves the admission queue or stops the running Git process.
 */
export interface WorktreeGit {
  /** `git worktree list`, parsed: no status read per tree. */
  listTrees(repositoryPath: string, options: WorktreeGitOptions): Promise<ReadonlyArray<unknown>>;
  /** `git status` of one worktree; rejects when Git cannot answer. */
  worktreeDirty(worktreePath: string, options: WorktreeGitOptions): Promise<boolean>;
  /** The facts of every local branch by name, from one bounded read of the repository. A reader without it knows none. */
  branchFacts?(repositoryPath: string, options: WorktreeGitOptions): Promise<ReadonlyMap<string, unknown>>;
}

export interface WorktreeDiscoveryLimits {
  /** Distinct repository listings in flight; a call needing more is `busy`/`discovery_capacity`. */
  maxRepositories: number;
  /** Distinct status reads in flight; a call needing more is `busy`/`discovery_capacity`. */
  maxStatuses: number;
  /**
   * Time from the start of one call after which it reads no more statuses and
   * branch facts: the reads still pending are left (aborted when no other call
   * shares them), their trees are released with `dirty: null`, so the repository
   * is `partial`, and without branch facts.
   * It stays below the query deadline, so slow status reads degrade the answer
   * instead of failing the whole call with `query_timed_out`.
   */
  statusBudgetMs: number;
}
export const WORKTREE_DISCOVERY_LIMITS: Readonly<WorktreeDiscoveryLimits> = Object.freeze({
  maxRepositories: 16, maxStatuses: 64, statusBudgetMs: PROJECT_WORKTREES_TIMEOUT_MS - 2_000,
});

export interface Shared<T> { promise: Promise<T>; controller: AbortController; waiters: number }

const cancelled = () => new OperationError("unavailable", "request_cancelled", { retry: "retry" });
const capacity = () => new OperationError("busy", "discovery_capacity", { retry: "retry" });
const isCapacity = (error: unknown) => error instanceof GitCommandCapacityError || (error instanceof OperationError && error.category === "busy");
/** Distinct reads in flight once `keys` have joined. */
const distinct = <T>(map: ReadonlyMap<string, T>, keys: readonly string[]) => map.size + keys.filter(key => !map.has(key)).length;
/** A signal that aborts with `signal` or after `ms` (at once when `ms` is not positive); `dispose` aborts it and clears the timer and the listener. */
function withDeadline(signal: AbortSignal, ms: number): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal.aborted || !(ms > 0)) controller.abort();
  else signal.addEventListener("abort", abort, { once: true });
  const timer = controller.signal.aborted ? undefined : setTimeout(abort, ms);
  timer?.unref?.();
  return { signal: controller.signal, dispose: () => { clearTimeout(timer); signal.removeEventListener("abort", abort); abort(); } };
}
const settle = <T>(promise: Promise<T>) => promise.then(value => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));

/**
 * Bounded, coalesced discovery for `project.worktrees`. One call discovers the
 * repositories of one project in order, with one budget of status reads for
 * all of them:
 *
 * 1. Every repository is listed (`git worktree list`), with no status read. The
 *    Git reader bounds the size of a listing.
 * 2. The budget is assigned in the caller's order: the first repository's
 *    trees first, until the budget is spent. Trees past it are never read;
 *    their repository reports `truncated`. A call may start after a named tree
 *    of its one repository; a listing without that tree is
 *    `conflict`/`resource_changed`.
 * 3. Only the assigned trees get a `git status`, so a call with many
 *    registrations or trees schedules at most its budget of status reads.
 *
 * With `insights`, each repository's branch facts are read next to its listing,
 * once for all its trees. A tree whose facts Git could not answer, or that has
 * no branch, has `null` ones; its repository's state does not change.
 *
 * Concurrent calls share a listing or the branch facts of one repository and a
 * status read of one worktree while it is in flight; nothing is cached after it settles, so every
 * call discovers again. A caller that leaves detaches only itself. When the
 * last caller of a shared read leaves before it settles, that read is aborted:
 * Git admission drops it from its queue or stops its process. Distinct reads
 * in flight are bounded; a call that would exceed a bound starts nothing new
 * and is refused as `busy`/`discovery_capacity` with retry, as is a call whose
 * Git command admission is full. A tree whose status Git could not read, or
 * did not read within the call's time budget (`statusBudgetMs`), is released
 * with `dirty: null` and makes its repository `partial`; a
 * repository whose listing failed is `unavailable`. Shared results are frozen
 * copies, so one caller cannot change what another receives.
 *
 * Every read runs behind the operational Git commands: the browser asks for all
 * registrations at once, and a server start must not wait for them.
 */
export class CoalescingWorktreeDiscovery implements WorktreeDiscoveryPort {
  readonly #listings = new Map<string, Shared<readonly WorktreeFact[]>>();
  readonly #branches = new Map<string, Shared<ReadonlyMap<string, unknown>>>();
  readonly #statuses = new Map<string, Shared<boolean>>();
  readonly #limits: WorktreeDiscoveryLimits;

  constructor(private readonly git: WorktreeGit, limits: Partial<WorktreeDiscoveryLimits> = {}) {
    if (typeof git?.listTrees !== "function" || typeof git.worktreeDirty !== "function") throw new TypeError("Invalid worktree reader.");
    this.#limits = { ...WORKTREE_DISCOVERY_LIMITS, ...limits };
  }

  /** Distinct repository listings in flight. */
  get inFlight(): number { return this.#listings.size; }
  /** Distinct status reads in flight. */
  get statusesInFlight(): number { return this.#statuses.size; }

  async discover(repositoryPaths: readonly string[], budget: number, signal: AbortSignal,
    { insights = false, after }: WorktreeDiscoveryOptions = {}): Promise<RepositoryDiscovery[]> {
    if (!Number.isSafeInteger(budget) || budget < 0 || !Array.isArray(repositoryPaths) || !repositoryPaths.every(path => typeof path === "string")
      || (after !== undefined && repositoryPaths.length !== 1)) {
      throw new OperationError("internal", "invalid_discovery");
    }
    if (signal.aborted) throw cancelled();
    const repositories = [...new Set(repositoryPaths)], { maxRepositories, maxStatuses, statusBudgetMs } = this.#limits;
    if (distinct(this.#listings, repositories) > maxRepositories || (insights && distinct(this.#branches, repositories) > maxRepositories)) throw capacity();
    // Status and branch reads stop at the call's time budget: one still pending then settles as a failure.
    const deadline = withDeadline(signal, statusBudgetMs);
    try {
      const facts = insights ? repositories.map(async path => [path, await settle(joinDiscovery(this.#branches, path,
        async shared => await this.git.branchFacts?.(path, { signal: shared, priority: "background" }) ?? new Map<string, unknown>(), deadline.signal))] as const) : [];
      const listed = new Map(await Promise.all(repositories.map(async path => [path, await settle(joinDiscovery(this.#listings, path, async shared => {
        const found = await this.git.listTrees(path, { signal: shared, priority: "background" });
        if (!Array.isArray(found)) throw new Error("Malformed worktree listing.");
        return Object.freeze(found.map(tree => {
          if (typeof tree !== "object" || tree === null || typeof (tree as { path?: unknown }).path !== "string") throw new Error("Malformed worktree.");
          return Object.freeze({ ...(tree as object) }) as WorktreeFact;
        }));
      }, signal))] as const)));
      this.#refuse(signal, [...listed.values()]);

      // The budget, in the caller's order, before any status read is scheduled.
      let remaining = budget;
      const assigned = repositoryPaths.map(path => {
        const listing = listed.get(path)!;
        if (!listing.ok) return null;
        const anchor = after === undefined ? -1 : listing.value.findIndex(tree => tree.path === after);
        if (after !== undefined && anchor < 0) throw new OperationError("conflict", "resource_changed");
        const rest = listing.value.slice(anchor + 1), trees = rest.slice(0, remaining);
        remaining -= trees.length;
        return { path, trees, truncated: trees.length < rest.length };
      });
      const paths = [...new Set(assigned.flatMap(entry => entry ? entry.trees.map(tree => tree.path as string) : []))];
      if (distinct(this.#statuses, paths) > maxStatuses) throw capacity();
      const statuses = new Map(await Promise.all(paths.map(async path =>
        [path, await settle(joinDiscovery(this.#statuses, path, shared => this.git.worktreeDirty(path, { signal: shared, priority: "background" }), deadline.signal))] as const)));
      const branches = new Map(await Promise.all(facts));
      this.#refuse(signal, [...statuses.values()]);

      return assigned.map((entry): RepositoryDiscovery => {
        if (!entry) return { state: "unavailable" };
        const known = branches.get(entry.path);
        let complete = true;
        const worktrees = entry.trees.map(tree => {
          const status = statuses.get(tree.path as string)!;
          const dirty = status.ok && typeof status.value === "boolean" ? status.value : null;
          if (dirty === null) complete = false;
          return Object.freeze({ ...tree, dirty,
            ...(insights ? { insights: known?.ok && typeof tree.branch === "string" ? known.value.get(tree.branch) ?? null : null } : {}) });
        });
        return { state: complete ? "complete" : "partial", worktrees, truncated: entry.truncated };
      });
    } finally {
      deadline.dispose();
    }
  }

  /** A cancelled caller, or any read refused for capacity, fails the whole call: it is never reported as a Git failure. */
  #refuse(signal: AbortSignal, outcomes: ReadonlyArray<{ ok: boolean; error?: unknown }>): void {
    if (signal.aborted) throw cancelled();
    if (outcomes.some(outcome => !outcome.ok && isCapacity(outcome.error))) throw capacity();
  }
}

/** Joins the shared read of `key`, starting it when none is in flight. Aborts it when its last caller leaves before it settles. */
export function joinDiscovery<T>(map: Map<string, Shared<T>>, key: string, start: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
  // An already aborted signal never fires `abort` again: join nothing and start nothing.
  if (signal.aborted) return Promise.reject(cancelled());
  let entry = map.get(key);
  if (!entry) {
    const controller = new AbortController();
    let promise: Promise<T>;
    try { promise = Promise.resolve(start(controller.signal)); } catch (error) { promise = Promise.reject(error); }
    const created: Shared<T> = { promise, controller, waiters: 0 };
    // The shared promise must never become an unhandled rejection when every caller left.
    promise.then(() => undefined, () => undefined).finally(() => { if (map.get(key) === created) map.delete(key); });
    map.set(key, created);
    entry = created;
  }
  const shared = entry;
  shared.waiters += 1;
  return new Promise<T>((resolve, reject) => {
    let left = false;
    const leave = () => { if (left) return false; left = true; signal.removeEventListener("abort", abort); shared.waiters -= 1; return true; };
    const abort = () => {
      if (!leave()) return;
      if (shared.waiters === 0 && map.get(key) === shared) { map.delete(key); shared.controller.abort(); }
      reject(cancelled());
    };
    signal.addEventListener("abort", abort, { once: true });
    shared.promise.then(value => { if (leave()) resolve(value); }, error => { if (leave()) reject(error); });
  });
}

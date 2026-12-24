import type { RegistrationView } from "./registry-claims";
import { livePhase, type RegistrationSnapshot } from "./registration-snapshot";

export type WorktreeFilter = "all" | "running" | "review" | "inactive" | "merged" | "unmerged" | "both";
export type WorktreeSort = "launched-desc" | "launched-asc" | "size-desc" | "size-asc" | "commit-desc" | "commit-asc" | "name";
export const worktreeSorts: WorktreeSort[] = ["launched-desc", "launched-asc", "size-desc", "size-asc", "commit-desc", "commit-asc", "name"];

const INACTIVE_MS = 30 * 86_400_000;

export type ClaimPin = Pick<RegistrationView, "relation" | "claimWorktreePath">;

/**
 * The rows of one project's worktrees. `inactive` and `merged` are the signals offered for cleanup, so each is true only
 * for a tree every fact of which is known. The default branch and a dirty, locked, running or claimed tree is neither.
 * Both are null when Git could not read the status, the default branch or the merge state, when the last discovery
 * failed, and when a claim of the registration did not release the tree it pins.
 */
export function worktreeInsights<S extends RegistrationSnapshot>(snapshot: S, now: number, claim: ClaimPin) {
  const storage = new Map(snapshot.storage.map((entry) => [entry.worktreePath, entry]));
  const { phase, worktreePath, startedAt } = snapshot.runtime;
  const pinUnknown = claim.relation !== "none" && claim.claimWorktreePath === null;
  return snapshot.worktrees.map((worktree) => {
    const sample = storage.get(worktree.path);
    const facts = worktree.insights;
    const running = livePhase(phase) && worktreePath === worktree.path;
    // A failed start belongs only to the worktree path recorded by the runtime.
    const failed = phase === "failed" && worktreePath === worktree.path;
    const lastLaunch = facts?.lastLaunchedAt ?? (running ? startedAt : null);
    const lastCommit = facts?.lastCommitAt ?? null;
    const protectedTree = facts?.isDefaultBranch === true || worktree.dirty === true || worktree.locked || running || claim.claimWorktreePath === worktree.path;
    const known = facts !== undefined && facts.isDefaultBranch !== null && facts.merged !== null && worktree.dirty !== null
      && !pinUnknown && snapshot.discovery.result !== "unavailable";
    const inactive = protectedTree ? false : known && lastLaunch !== null && lastCommit !== null
      ? now - Math.max(Date.parse(lastLaunch), Date.parse(lastCommit)) >= INACTIVE_MS : null;
    const merged = protectedTree ? false : known ? facts.merged : null;
    return { snapshot, worktree, running, failed, lastLaunch, lastCommit, inactive, merged, bytes: sample?.totalBytes ?? null, measuredAt: sample?.measuredAt ?? null, measurementStatus: sample?.status ?? "unmeasured" };
  });
}
export type WorktreeInsight<S extends RegistrationSnapshot = RegistrationSnapshot> = ReturnType<typeof worktreeInsights<S>>[number];

/** The tree of a live server comes first in every order, then one whose server failed. */
const rank = ({ running, failed }: WorktreeInsight) => running ? 0 : failed ? 1 : 2;

export function filterWorktrees<R extends WorktreeInsight>(rows: R[], query: string, filter: WorktreeFilter, sort: WorktreeSort): R[] {
  const search = query.trim().toLowerCase();
  const filtered = rows.filter(({ snapshot, worktree: w, running, inactive, merged }) =>
    `${snapshot.project.name} ${w.branch ?? "detached HEAD"} ${w.path} ${w.head}`.toLowerCase().includes(search)
    && (filter === "all" || filter === "running" && running || filter === "merged" && merged === true
      || filter === "unmerged" && w.insights?.merged === false && w.insights.isDefaultBranch === false || filter === "inactive" && inactive === true
      || filter === "both" && inactive === true && merged === true || filter === "review" && (inactive === true || merged === true)),
  );
  const value = (row: R) => sort.startsWith("size") ? row.bytes
    : sort.startsWith("commit") ? row.lastCommit ? Date.parse(row.lastCommit) : null
      : row.lastLaunch ? Date.parse(row.lastLaunch) : null;
  const name = (row: R) => row.worktree.branch ?? row.worktree.path;
  return filtered.sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (sort !== "name") {
      const av = value(a), bv = value(b);
      if (av === null && bv !== null) return 1;
      if (bv === null && av !== null) return -1;
      if (av !== null && bv !== null && av !== bv) return (av - bv) * (sort.endsWith("desc") ? -1 : 1);
    }
    return name(a).localeCompare(name(b), undefined, { numeric: true }) || a.worktree.path.localeCompare(b.worktree.path);
  });
}

/** The rows by project, the project of the first row first, so a sort order also orders the projects. */
export function groupByProject<R extends WorktreeInsight>(rows: R[]): R[][] {
  const groups = new Map<string, R[]>();
  for (const row of rows) {
    const { id } = row.snapshot.project;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return [...groups.values()];
}

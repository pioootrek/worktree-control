import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { RegistrationView } from "@/features/projects/registry-claims";
import type { WorktreeTarget } from "@/features/projects/worktree-action-host";

type Shown = Pick<ConfiguredSnapshot, "project" | "runtime" | "worktrees">;

/**
 * The worktree the palette acts on: the one the user pointed at last, else the one the server uses, else the one this
 * tab claimed. Among several projects a used or claimed one counts only when it is the only one.
 */
export function currentWorktree(pointed: WorktreeTarget | null, shown: readonly Shown[], claimOf: (registrationId: string) => RegistrationView): WorktreeTarget | null {
  const owner = pointed && shown.find(({ project }) => project.id === pointed.registrationId);
  if (owner && owner.worktrees.some(({ path }) => path === pointed.path)) return pointed;

  const running = shown.flatMap(({ project, runtime }) => (runtime.phase !== "stopped" && runtime.worktreePath !== null ? [{ registrationId: project.id, path: runtime.worktreePath }] : []));
  if (running.length > 0) return running.length === 1 ? running[0] : null;

  const claimed = shown.flatMap(({ project }) => {
    const { relation, claimWorktreePath } = claimOf(project.id);
    return relation === "own" && claimWorktreePath !== null ? [{ registrationId: project.id, path: claimWorktreePath }] : [];
  });
  return claimed.length === 1 ? claimed[0] : null;
}

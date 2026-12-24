import { withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import type { TranslationKey } from "@/i18n/messages";
import type { ReserveAction, RuntimeAction } from "./registration-actions";
import { claimPins, type RegistrationView } from "./registry-claims";

/** `open` shows the running server; the others are the shared claim and runtime operations. */
export type WorktreeActionId = "open" | RuntimeAction | ReserveAction;

/** One action a worktree offers now. What the session may not do is not in the list at all. */
export interface WorktreeAction {
  id: WorktreeActionId;
  title: TranslationKey;
  disabled: boolean;
  /** Why it is disabled, when there is more to say than that something is under way. */
  reason: TranslationKey | null;
  /** Asked for once more before it is sent: other people or a running server feel it. */
  confirm: boolean;
}

const TITLES: Record<WorktreeActionId, TranslationKey> = {
  open: "row.open", start: "row.start", switch: "row.switch", restart: "row.restart", stop: "row.stop", "force-stop": "registration.forceStop",
  acquire: "project.reserve", renew: "registration.renew", release: "project.release", "force-release": "project.forceRelease",
};
const CONFIRMED: ReadonlySet<WorktreeActionId> = new Set<WorktreeActionId>(["switch", "restart", "stop", "force-stop", "force-release"]);

/**
 * What can be done with one worktree, for every place that offers it. The server comes first, led by the one action the
 * tree's row shows as its button; the claim follows. `busy`: an action of the registration is under way. `ready`: the
 * session can send operations.
 */
export function worktreeActions({ snapshot, worktree, view, access, busy, ready }: {
  snapshot: Pick<ConfiguredSnapshot, "project" | "runtime" | "configuration">;
  worktree: Pick<ConfiguredSnapshot["worktrees"][number], "path" | "prunable">;
  view: RegistrationView;
  access: Pick<SessionAccess, "project">;
  busy: boolean;
  ready: boolean;
}): WorktreeAction[] {
  const { project, runtime, configuration } = snapshot;
  const may = (permission: Parameters<SessionAccess["project"]>[1]) => access.project(project.id, permission) !== "denied";
  const controls = may("runtime:control");
  const claims = may("claims:manage");
  const administers = may("runtime:administer");
  // Only another session's claim blocks the server; the claim this session holds protects it from others.
  const heldByOther = view.relation === "other";
  const located = runtime.worktreePath === worktree.path;
  const running = runtime.phase === "running";
  const unavailable = busy || !ready;
  const blocked = unavailable || heldByOther || worktree.prunable;
  const reserved: TranslationKey | null = heldByOther ? "row.reserved" : null;

  const actions: WorktreeAction[] = [];
  const offer = (id: WorktreeActionId, disabled: boolean, reason: TranslationKey | null = null) => {
    actions.push({ id, title: TITLES[id], disabled, reason, confirm: CONFIRMED.has(id) });
  };

  // While the configuration is unknown the server actions stay and the controller decides.
  if (!withoutServer(snapshot)) {
    if (running && located) {
      // Opening needs the server's protocol, which only the configuration tells: while it is unknown nothing is guessed.
      offer("open", busy || configuration === null, configuration === null ? "row.openProtocolUnknown" : null);
      if (controls) {
        offer("restart", blocked, reserved);
        offer("stop", blocked, reserved);
      }
    } else if (controls) {
      offer(running ? "switch" : "start", blocked, reserved);
    }
    // A human may stop the server another session's claim protects, which leaves the claim held.
    if (administers && heldByOther && located && (running || runtime.phase === "starting" || runtime.phase === "stopping")) offer("force-stop", unavailable);
  }

  const pinned = claimPins(view, worktree.path);
  if (pinned && view.relation === "own") {
    // An archived project's claim can only be released.
    if (claims && !view.archived) offer("renew", unavailable);
    if (claims) offer("release", unavailable);
  } else if (pinned && heldByOther && administers) {
    offer("force-release", unavailable);
  } else if (claims) {
    offer("acquire", blocked || view.relation !== "none" || view.archived, reserved);
  }
  return actions;
}

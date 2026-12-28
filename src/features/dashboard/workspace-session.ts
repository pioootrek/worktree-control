import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { OperationCredential } from "@/features/operations/operation-client";
import type { SessionLostNotice } from "@/features/account/session-lost-notice";
import type { SessionDescription } from "@/features/projects/project-reads-client";

/**
 * Who works in this tab, whatever the way of signing in: `useWorkspace` reads and writes under it alone. One object for
 * the whole session: another object is another session, whose views mount anew and which no late answer of the one
 * before reaches.
 */
export interface WorkspaceSession {
  /** Differs from every other session of the tab, also one with the same credential. */
  readonly key: string;
  readonly credential: OperationCredential;
  /**
   * The signed-in account, which every description of the session names; null for the installation itself, whose
   * description names none.
   */
  readonly accountId: string | null;
  /** The tab's coordination handle, the same one on every call; called only after `session.describe` proved the identity. */
  readonly coordination: () => TabCoordination;
  /** A description the sign-in just read, used once instead of describing again. */
  readonly described: SessionDescription | null;
  /**
   * Ends the session; ending one that is not on screen any more does nothing. `refused`: the controller refused the
   * credential. `openMode`: it did because the installation now runs in open mode. The notice tells an account on the
   * sign-in screen what ended its session.
   */
  readonly end: (reason: SessionEnd, notice?: SessionLostNotice) => void;
}

export type SessionEnd = "refused" | "openMode" | "signOut";

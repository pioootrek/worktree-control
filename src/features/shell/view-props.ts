import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionLostNotice } from "@/features/account/session-lost-notice";
import type { WorkspaceSession } from "@/features/dashboard/workspace-session";
import type { OpenProjectDialog } from "./use-project-dialog";
import type { OpenView } from "./use-view-address";
import type { useWorkspaceActions, Workspace } from "./use-workspace-actions";

/** What only the installation's own way of signing in has; an account session has none of it. */
export interface InstallationExtras {
  /** The session's token, or the open-mode marker. */
  token: string;
}

/** What only a signed-in account has. */
export interface AccountExtras {
  /** The signed-in account's own ID. */
  id: string;
  /** The session is gone; the notice says on the sign-in screen what ended it. */
  onSessionLost: (notice?: SessionLostNotice) => void;
  /** Signs out, so that the user can sign in again for a fresh login. */
  onReauthenticate: () => void;
}

/** What the shell gives every view. */
export interface ViewProps {
  session: WorkspaceSession;
  installation: InstallationExtras | null;
  account: AccountExtras | null;
  workspace: Workspace;
  actions: ReturnType<typeof useWorkspaceActions>;
  /** "All projects" is chosen. */
  all: boolean;
  /** None with "All projects". */
  selected: ConfiguredSnapshot | undefined;
  /** Every listed registration, or the selected one. */
  shown: ConfiguredSnapshot[];
  /** Another selection mounts a view anew, without the filters and details of the one before. */
  selectionKey: string | undefined;
  /** The registration whose test presets are read. */
  testForm: string | null;
  setTestForm: (registrationId: string | null) => void;
  resources: { view: string; setView: (view: string) => void };
  /** Shows the logs of one registration and focuses them. */
  openLogs: (registrationId: string) => void;
  openView: OpenView;
  /** True once after Knowledge was opened to search. */
  takeSearchFocus: () => boolean;
  /** The project of the Roles view as typed in the address. */
  rolesProject: string | null;
  /**
   * Tells the shell of the restore this tab asked for. `stopping`: the controller stops because it was accepted, null
   * while that is being asked. `followed`: its end is not known yet, so it is asked about in every view.
   */
  onRestoring: (stopping: boolean | null, followed: boolean) => void;
  /** Null while project management cannot be opened. */
  openProjectDialog: OpenProjectDialog | null;
}

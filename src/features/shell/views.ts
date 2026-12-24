import { BookOpen, ChartNoAxesGantt, FlaskConical, Gauge, GitBranch, HardDrive, KeyRound, ScrollText, SlidersHorizontal, Users, type LucideIcon } from "lucide-react";
import type { ComponentType } from "react";

import type { SessionAccess } from "@/features/dashboard/session-access";
import type { WorkspaceSession } from "@/features/dashboard/workspace-session";
import type { TranslationKey } from "@/i18n/messages";
import type { Permission } from "@/shared/contracts/operations";
import { AccountsPage } from "./accounts-page";
import { ConfigurationPage } from "./configuration-page";
import { SystemPage } from "./system-page";
import type { ViewId } from "./view-address";
import type { ViewProps } from "./view-props";
import { AnalysisPage, KnowledgePage, LogsPage, ResourcesPage, TestsPage, VaultPage, WorktreesPage } from "./workspace-pages";

type Kind = WorkspaceSession["kind"];

/** One view: the only place that says how it is named, reached and permitted, and what draws it. */
export interface ViewDef {
  id: ViewId;
  icon: LucideIcon;
  label: TranslationKey;
  /** Opens the view after `g`. */
  key: string;
  /** Shows registrations, so the project choice applies to it. */
  ofProjects: boolean;
  /** Left out of the sidebar, the palette and the shortcuts where this is false. */
  offered: (access: SessionAccess, kind: Kind) => boolean;
  /** What a session it is not offered to lacks; null when it is a matter of the kind of session. */
  permission: Permission | null;
  Page: ComponentType<ViewProps>;
}

const always = () => true;
const signedInByInstallation = (kind: Kind) => kind !== "account";

export const VIEWS: readonly ViewDef[] = [
  { id: "worktrees", icon: GitBranch, label: "dashboard.navWorktrees", key: "w", ofProjects: true, offered: always, permission: null, Page: WorktreesPage },
  { id: "tests", icon: FlaskConical, label: "dashboard.navTests", key: "t", ofProjects: true, offered: access => access.any("tests:read") !== "denied", permission: "tests:read", Page: TestsPage },
  { id: "analysis", icon: ChartNoAxesGantt, label: "dashboard.navAnalysis", key: "a", ofProjects: true, offered: access => access.any("tests:read") !== "denied", permission: "tests:read", Page: AnalysisPage },
  { id: "resources", icon: HardDrive, label: "dashboard.navResources", key: "r", ofProjects: true, offered: access => access.any("project:read") !== "denied", permission: "project:read", Page: ResourcesPage },
  { id: "logs", icon: ScrollText, label: "project.logs", key: "l", ofProjects: true, offered: access => access.any("logs:read") !== "denied", permission: "logs:read", Page: LogsPage },
  {
    id: "configuration", icon: SlidersHorizontal, label: "dashboard.navConfiguration", key: "c", ofProjects: true, permission: "config:read",
    // Its values and the detaching of a registration have permissions of their own.
    offered: access => (["config:read", "secrets:read", "secrets:write", "project:manage"] as const).some(permission => access.any(permission) !== "denied"),
    Page: ConfigurationPage,
  },
  { id: "knowledge", icon: BookOpen, label: "knowledge.title", key: "k", ofProjects: false, offered: access => access.any("knowledge:read") !== "denied", permission: "knowledge:read", Page: KnowledgePage },
  { id: "vault", icon: KeyRound, label: "dashboard.navVault", key: "v", ofProjects: true, offered: (_access, kind) => signedInByInstallation(kind), permission: null, Page: VaultPage },
  {
    id: "system", icon: Gauge, label: "layout.system", key: "s", ofProjects: false, permission: "diagnostics:read",
    // The installation's view also holds the backups, which have credentials of their own.
    offered: (access, kind) => signedInByInstallation(kind) || (["diagnostics:read", "capacity:read"] as const).some(permission => access.installation(permission) !== "denied"),
    Page: SystemPage,
  },
  {
    id: "accounts", icon: Users, label: "accountAdmin.title", key: "u", ofProjects: false, permission: "accounts:manage",
    offered: (access, kind) => signedInByInstallation(kind) && access.installation("accounts:manage") !== "denied",
    Page: AccountsPage,
  },
];

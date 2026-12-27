import {
  Archive, BookOpen, CalendarClock, ChartNoAxesGantt, FlaskConical, Gauge, GitBranch, HardDrive, KeyRound, ScrollText, ServerCog, ShieldCheck, SlidersHorizontal, UserCog, Users, type LucideIcon,
} from "lucide-react";
import type { ComponentType } from "react";

import type { SessionAccess } from "@/features/dashboard/session-access";
import type { WorkspaceSession } from "@/features/dashboard/workspace-session";
import type { TranslationKey } from "@/i18n/messages";
import type { Permission } from "@/shared/contracts/operations";
import { AccountsPage, RolesPage, SecurityPage } from "./accounts-page";
import { BackupsPage } from "./backups-page";
import { ConfigurationPage } from "./configuration-page";
import { ExportsPage } from "./exports-page";
import { SystemPage } from "./system-page";
import { VaultPage } from "./vault-page";
import type { ViewId } from "./view-address";
import type { ViewProps } from "./view-props";
import { WorkersPage } from "./workers-page";
import { AnalysisPage, KnowledgePage, LogsPage, ResourcesPage, TestsPage, WorktreesPage } from "./workspace-pages";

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
  /** The kinds of session that have it; left out, every kind. */
  kinds?: readonly Kind[];
  /** Whether the session may use it; without it the view is left out of the sidebar, the palette and the shortcuts. */
  offered: (access: SessionAccess) => boolean;
  /** What a session it is not offered to lacks. */
  permission: Permission | null;
  /** Reached from the user menu instead of the sidebar. */
  inUserMenu?: boolean;
  Page: ComponentType<ViewProps>;
}

const always = () => true;
const inAnyProject = (...permissions: Parameters<SessionAccess["any"]>) => (access: SessionAccess) => access.any(...permissions) !== "denied";
const inInstallation = (permission: Parameters<SessionAccess["installation"]>[0]) => (access: SessionAccess) => access.installation(permission) !== "denied";
const either = (...rules: readonly ViewDef["offered"][]) => (access: SessionAccess) => rules.some(rule => rule(access));

export const VIEWS: readonly ViewDef[] = [
  // Whoever may only create projects adds the first one here.
  { id: "worktrees", icon: GitBranch, label: "dashboard.navWorktrees", key: "w", ofProjects: true, offered: either(inAnyProject("project:read"), inInstallation("projects:create")), permission: "project:read", Page: WorktreesPage },
  { id: "tests", icon: FlaskConical, label: "dashboard.navTests", key: "t", ofProjects: true, offered: inAnyProject("tests:read"), permission: "tests:read", Page: TestsPage },
  { id: "analysis", icon: ChartNoAxesGantt, label: "dashboard.navAnalysis", key: "a", ofProjects: true, offered: inAnyProject("tests:read"), permission: "tests:read", Page: AnalysisPage },
  { id: "resources", icon: HardDrive, label: "dashboard.navResources", key: "r", ofProjects: true, offered: inAnyProject("project:read"), permission: "project:read", Page: ResourcesPage },
  { id: "logs", icon: ScrollText, label: "project.logs", key: "l", ofProjects: true, offered: inAnyProject("logs:read"), permission: "logs:read", Page: LogsPage },
  // Whoever holds `workers:manage` may run tests in every project, but there may be no project yet.
  {
    id: "workers", icon: ServerCog, label: "workers.title", key: "m", ofProjects: true, permission: "tests:run",
    offered: either(inAnyProject("tests:run"), inInstallation("workers:manage")), Page: WorkersPage,
  },
  // Values and the detaching of a registration have permissions of their own, and a role with values alone lists no project.
  { id: "configuration", icon: SlidersHorizontal, label: "dashboard.navConfiguration", key: "c", ofProjects: true, offered: always, permission: null, Page: ConfigurationPage },
  { id: "knowledge", icon: BookOpen, label: "knowledge.title", key: "k", ofProjects: false, offered: inAnyProject("knowledge:read"), permission: "knowledge:read", Page: KnowledgePage },
  {
    id: "vault", icon: KeyRound, label: "dashboard.navVault", key: "v", ofProjects: true, permission: "secrets:read",
    offered: either(inAnyProject("secrets:read"), inAnyProject("secrets:write"), inAnyProject("roles:manage"), inInstallation("vault:recover")),
    Page: VaultPage,
  },
  {
    id: "exports", icon: CalendarClock, label: "dashboard.navExports", key: "e", ofProjects: false, permission: "knowledge:export",
    offered: either(inAnyProject("knowledge:export", "attachments:read"), inInstallation("backups:manage")),
    Page: ExportsPage,
  },
  { id: "backups", icon: Archive, label: "backups.title", key: "b", ofProjects: false, offered: inInstallation("backups:manage"), permission: "backups:manage", Page: BackupsPage },
  {
    id: "system", icon: Gauge, label: "layout.system", key: "s", ofProjects: false, permission: "project:read",
    // Whoever reads a project sees how many servers and tests may run.
    offered: either(inAnyProject("project:read"), inInstallation("capacity:read"), inInstallation("diagnostics:read")),
    Page: SystemPage,
  },
  { id: "accounts", icon: Users, label: "accountAdmin.title", key: "u", ofProjects: false, offered: inInstallation("accounts:manage"), permission: "accounts:manage", Page: AccountsPage },
  { id: "roles", icon: UserCog, label: "account.tab.roles", key: "o", ofProjects: false, kinds: ["account"], offered: inAnyProject("roles:manage"), permission: "roles:manage", Page: RolesPage },
  { id: "security", icon: ShieldCheck, label: "account.tab.security", key: "y", ofProjects: false, kinds: ["account"], offered: always, permission: null, inUserMenu: true, Page: SecurityPage },
];

export const existsFor = ({ kinds }: ViewDef, kind: Kind) => kinds === undefined || kinds.includes(kind);

/** The view of an address that names none: the first one of the sidebar the session may use. */
export const firstView = (views: readonly ViewDef[]): ViewId => views.find(({ inUserMenu }) => !inUserMenu)?.id ?? "configuration";

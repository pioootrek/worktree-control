"use client";

import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { SidebarProvider } from "@/components/ui/sidebar";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { launchPresetOf, offered } from "@/features/configuration/configuration-model";
import { EmptyState } from "@/features/dashboard/empty-state";
import type { ProjectSection } from "@/features/dashboard/project-navigation";
import { ALL_PROJECTS, useProjectSelection } from "@/features/dashboard/project-selection";
import { useTheme } from "@/features/dashboard/theme-toggle";
import { useWorkspace } from "@/features/dashboard/use-dashboard";
import type { WorkspaceSession } from "@/features/dashboard/workspace-session";
import { LiveChanges } from "@/features/events/live-changes";
import { viewOf } from "@/features/projects/registry-claims";
import { WorktreeActionProvider, type WorktreeTarget } from "@/features/projects/worktree-action-host";
import { dashboardSummary } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { readStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { AppHeader } from "./app-header";
import { AppSidebar } from "./app-sidebar";
import { currentWorktree } from "./current-worktree";
import { ProjectCombobox } from "./project-combobox";
import { ShellCommands } from "./shell-commands";
import { ShellAlerts, ShellBanners, ShellNotice } from "./shell-notices";
import { usePointedWorktree } from "./use-pointed-worktree";
import { useProjectDialog } from "./use-project-dialog";
import { useViewAddress } from "./use-view-address";
import { useWorkspaceActions } from "./use-workspace-actions";
import { UserMenu } from "./user-menu";
import type { ViewId } from "./view-address";
import type { InstallationExtras } from "./view-props";
import { VIEWS } from "./views";

const SIDEBAR_STORAGE = "sidebar";

/**
 * Which of the workspace's read plans a view needs (`refresh-plan.ts`). Configuration reads like Logs, which is the
 * configuration alone, and with Godot Web like Worktrees; a view of the whole installation reads nothing of the projects.
 */
function readsOf(view: ViewId, all: boolean, godotWeb: boolean): ProjectSection {
  switch (view) {
    case "configuration": return all ? "vault" : godotWeb ? "worktrees" : "logs";
    case "system": case "accounts": return "vault";
    default: return view;
  }
}

/**
 * The frame around every view, for one session of any kind: mount it anew for another session, so that no draft,
 * dialog or late answer of the one before remains.
 */
export function WorkspaceShell({ session, installation, who, onSignOut, onSecurity }: {
  session: WorkspaceSession;
  installation: InstallationExtras | null;
  /** Who is signed in, or how. */
  who: string;
  onSignOut?: () => void;
  /** Opens the sign-in methods of an account. */
  onSecurity?: () => void;
}) {
  const { t, locale } = useI18n();
  const theme = useTheme();
  const [view, openAddress] = useViewAddress();
  const { selectedProjectId, selectProject } = useProjectSelection();
  const all = selectedProjectId === ALL_PROJECTS;
  const [testForm, setTestForm] = useState<string | null>(null);
  const [resourceView, setResourceView] = useState("storage");
  const [readsGodotWeb, setReadsGodotWeb] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => readStoredValue(window.localStorage, SIDEBAR_STORAGE) !== "collapsed");
  const changeSidebar = useCallback((open: boolean) => {
    setSidebarOpen(open);
    writeStoredValue(window.localStorage, SIDEBAR_STORAGE, open ? "expanded" : "collapsed");
  }, []);

  const workspace = useWorkspace(session, { section: readsOf(view, all, readsGodotWeb), all, selected: selectedProjectId, testForm, diagnostics: view === "system" });
  const actions = useWorkspaceActions(workspace);
  const { data, access, loading, knowledge, projectsListed, projectsUnavailable, incompleteProjects, registryViews, refreshFailure } = workspace;
  const { projects } = data;
  const selected = all ? undefined : projects.find(({ project }) => project.id === selectedProjectId) ?? projects[0];
  const shown = useMemo(() => (all ? projects : selected ? [selected] : []), [all, projects, selected]);
  const needsGodotWeb = view === "configuration" && selected !== undefined && launchPresetOf(selected) === "godot-web";
  if (needsGodotWeb !== readsGodotWeb) setReadsGodotWeb(needsGodotWeb);

  const views = useMemo(() => VIEWS.filter(({ offered: isOffered }) => isOffered(access, session.kind)), [access, session.kind]);
  const current = VIEWS.find(({ id }) => id === view)!;

  const projectTrigger = useRef<HTMLButtonElement>(null);
  const emptyAddTrigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const manageable = knowledge !== null && projectsListed;
  const { dialog, open: openProjectDialog, forgetFocus } = useProjectDialog({
    knowledge, offered: manageable, projects, onChanged: workspace.refreshProjects, fallbacks: [projectTrigger, emptyAddTrigger, heading],
  });
  /** Adding a project is offered apart from managing the listed ones. */
  const creatable = manageable && offered(access.installation("projects:create"));

  const [pointed, point] = usePointedWorktree();
  const paletteWorktree = useMemo(() => currentWorktree(pointed, shown, id => viewOf(registryViews, id)), [pointed, registryViews, shown]);
  const openView = useCallback((next: ViewId) => { forgetFocus(); openAddress(next); }, [forgetFocus, openAddress]);
  const chooseProject = useCallback((value: string) => {
    forgetFocus();
    point(null);
    selectProject(value);
    window.scrollTo({ top: 0, behavior: "instant" });
  }, [forgetFocus, point, selectProject]);
  const chooseWorktree = useCallback((target: WorktreeTarget) => {
    if (!all) selectProject(target.registrationId);
    openView("worktrees");
    point(target);
  }, [all, openView, point, selectProject]);

  /** The registration whose log console takes focus once it is on the page. */
  const awaitedLogs = useRef<string | null>(null);
  const openLogs = (registrationId: string) => {
    awaitedLogs.current = registrationId;
    selectProject(registrationId);
    openView("logs");
  };
  useEffect(() => {
    if (view !== "logs" || awaitedLogs.current === null || awaitedLogs.current !== selectedProjectId) return;
    const frame = requestAnimationFrame(() => {
      const title = document.querySelector<HTMLElement>("[data-logs-dashboard] [data-log-console] h3");
      if (title) { title.focus(); awaitedLogs.current = null; }
    });
    return () => cancelAnimationFrame(frame);
  }, [view, selectedProjectId, loading, projects]);

  let content: ReactNode;
  if (loading) {
    content = <ViewLoading shape="table" label={t("dashboard.connecting")} />;
  } else if (!views.includes(current)) {
    const name = t(current.label);
    content = <ViewEmpty title={current.permission ? t("shell.viewDenied", { view: name, permission: current.permission }) : t("shell.viewAbsent", { view: name })} />;
  } else if (current.ofProjects && projects.length === 0) {
    // An empty registry answer offers registration; a refused or incomplete one is not an empty installation.
    content = projectsUnavailable || incompleteProjects.length > 0 ? null
      : creatable ? <EmptyState buttonRef={emptyAddTrigger} onAdd={trigger => openProjectDialog("create", { trigger })} onManage={trigger => openProjectDialog("manage", { trigger })} />
        : <ViewEmpty title={t("shell.noProjects")} />;
  } else {
    content = (
      <current.Page session={session} installation={installation} workspace={workspace} actions={actions} all={all} selected={selected} shown={shown}
        selectionKey={all ? ALL_PROJECTS : selected?.project.id} testForm={testForm} setTestForm={setTestForm} resources={{ view: resourceView, setView: setResourceView }}
        openLogs={openLogs} openProjectDialog={manageable ? openProjectDialog : null} />
    );
  }

  return (
    <LiveChanges value={workspace.changes}>
      <WorktreeActionProvider snapshots={projects} controlsFor={actions.controlsFor} access={access} aggregate={all} setError={workspace.setError}>
        <SidebarProvider open={sidebarOpen} onOpenChange={changeSidebar} style={{ "--sidebar-width": "13rem" } as CSSProperties}>
          <ShellCommands workspace={workspace} views={views} onOpenView={openView} onChooseProject={chooseProject} onChooseWorktree={chooseWorktree}
            current={paletteWorktree} openProjectDialog={manageable ? openProjectDialog : null} mayCreateProject={creatable} theme={theme} onSignOut={onSignOut} />
          <AppSidebar views={views} view={view} onOpen={openView}
            scope={!current.ofProjects ? t(current.label) : all ? t("projectSwitcher.all") : selected?.project.name ?? t("projectSwitcher.none")} />
          <main className="min-w-0 flex-1">
            <AppHeader title={t(current.label)} titleRef={heading} open={session.kind === "open"} failure={refreshFailure}
              project={current.ofProjects && projects.length > 0 && (
                <ProjectCombobox projects={projects} views={registryViews} value={all ? ALL_PROJECTS : selected?.project.id ?? null} triggerRef={projectTrigger}
                  onChoose={chooseProject} onManage={manageable ? () => openProjectDialog("manage", { trigger: projectTrigger.current }) : undefined} />
              )}
              menu={<UserMenu who={who} summary={loading ? undefined : dashboardSummary(locale, workspace.runningCount, projects.length)} theme={theme} onSecurity={onSecurity} onSignOut={onSignOut} />} />
            <ShellBanners open={session.kind === "open"} workspace={workspace} />
            <div className="mx-auto grid max-w-[1460px] min-w-0 grid-cols-1 gap-4 px-3 py-4 sm:px-4 lg:px-6">
              <ShellAlerts workspace={workspace} ofProjects={current.ofProjects} />
              {content}
            </div>
          </main>
          <ShellNotice workspace={workspace} />
          {dialog}
        </SidebarProvider>
      </WorktreeActionProvider>
    </LiveChanges>
  );
}

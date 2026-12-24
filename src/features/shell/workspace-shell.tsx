"use client";

import { FolderCog } from "lucide-react";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { SidebarProvider } from "@/components/ui/sidebar";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import { EmptyState } from "@/features/dashboard/empty-state";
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
import { type OpenView, useViewAddress } from "./use-view-address";
import { useWorkspaceActions } from "./use-workspace-actions";
import { UserMenu } from "./user-menu";
import type { ViewId } from "./view-address";
import type { AccountExtras, InstallationExtras } from "./view-props";
import { existsFor, firstView, VIEWS } from "./views";

const SIDEBAR_STORAGE = "sidebar";

/**
 * The frame around every view, for one session of any kind: mount it anew for another session, so that no draft,
 * dialog or late answer of the one before remains.
 */
export function WorkspaceShell({ session, installation, account, who, onSignOut }: {
  session: WorkspaceSession;
  installation: InstallationExtras | null;
  account: AccountExtras | null;
  /** Who is signed in, or how. */
  who: string;
  onSignOut?: () => void;
}) {
  const { t, locale } = useI18n();
  const theme = useTheme();
  const [address, openAddress] = useViewAddress();
  /** The view of an address that names none; what the session may use is known only after its first read. */
  const [unnamed, setUnnamed] = useState<ViewId>("worktrees");
  const view = address.view ?? unnamed;
  const { selectedProjectId, selectProject: storeProject } = useProjectSelection(session.kind);
  const all = selectedProjectId === ALL_PROJECTS;
  const [testForm, setTestForm] = useState<string | null>(null);
  const [resourceView, setResourceView] = useState("storage");
  const [sidebarOpen, setSidebarOpen] = useState(() => readStoredValue(window.localStorage, SIDEBAR_STORAGE) !== "collapsed");
  const changeSidebar = useCallback((open: boolean) => {
    setSidebarOpen(open);
    writeStoredValue(window.localStorage, SIDEBAR_STORAGE, open ? "expanded" : "collapsed");
  }, []);

  const workspace = useWorkspace(session, { section: view, all, selected: selectedProjectId, testForm, diagnostics: view === "system" });
  const actions = useWorkspaceActions(workspace);
  const { data, access, loading, knowledge, projectsListed, projectsUnavailable, incompleteProjects, registryProjects, registryViews, refreshFailure } = workspace;
  const { projects } = data;
  const selected = all ? undefined : projects.find(({ project }) => project.id === selectedProjectId) ?? projects[0];
  const shown = useMemo(() => (all ? projects : selected ? [selected] : []), [all, projects, selected]);

  // Nothing is offered to an account before its rights are known.
  const undescribed = session.kind === "account" && loading && knowledge === null;
  const views = useMemo(() => (undescribed ? [] : VIEWS.filter(def => existsFor(def, session.kind) && def.offered(access))), [access, session.kind, undescribed]);
  const sidebarViews = useMemo(() => views.filter(({ inUserMenu }) => !inUserMenu), [views]);
  const current = VIEWS.find(({ id }) => id === view)!;
  const first = undescribed ? unnamed : firstView(views);
  if (first !== unnamed) setUnnamed(first);

  /** The registration on screen as last listed, to say so when another one takes its place because it is gone. */
  const [shownAs, setShownAs] = useState<{ id: string; name: string } | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);
  const selectProject = useCallback((id: string) => { setRemoved(null); storeProject(id); }, [storeProject]);
  const now = selected?.project;
  if (!loading && !projectsUnavailable && (shownAs?.id !== now?.id || shownAs?.name !== now?.name)) {
    if (shownAs?.id !== now?.id) setRemoved(shownAs && !projects.some(({ project }) => project.id === shownAs.id) ? shownAs.name : null);
    setShownAs(now ? { id: now.id, name: now.name } : null);
  }

  const projectTrigger = useRef<HTMLButtonElement>(null);
  const emptyTrigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const manageable = knowledge !== null && projectsListed;
  const { dialog, open: openProjectDialog, forgetFocus } = useProjectDialog({
    knowledge, offered: manageable, projects, onChanged: workspace.refreshProjects, fallbacks: [projectTrigger, emptyTrigger, heading],
  });
  /** Adding a project is offered apart from managing the listed ones. */
  const creatable = manageable && offered(access.installation("projects:create"));

  const [pointed, point] = usePointedWorktree();
  const paletteWorktree = useMemo(() => currentWorktree(pointed, shown, id => viewOf(registryViews, id)), [pointed, registryViews, shown]);
  const openView = useCallback<OpenView>((next, options) => { forgetFocus(); openAddress(next, options); }, [forgetFocus, openAddress]);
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

  /** Where an account that lists no registration names one by its ID. */
  const valuesById = account !== null && view === "configuration" && (offered(access.any("secrets:read")) || offered(access.any("secrets:write")));
  let content: ReactNode;
  if (loading) {
    content = <ViewLoading shape="table" label={t("dashboard.connecting")} />;
  } else if (!views.includes(current)) {
    const name = t(current.label);
    content = <ViewEmpty title={current.permission && existsFor(current, session.kind) ? t("shell.viewDenied", { view: name, permission: current.permission }) : t("shell.viewAbsent", { view: name })} />;
  } else if (current.ofProjects && projects.length === 0 && !valuesById) {
    // An empty registry answer offers registration; a refused or incomplete one is not an empty installation.
    content = projectsUnavailable || incompleteProjects.length > 0 ? null
      : creatable ? <EmptyState buttonRef={emptyTrigger} onAdd={trigger => openProjectDialog("create", { trigger })} onManage={trigger => openProjectDialog("manage", { trigger })} />
        : registryProjects.length > 0 ? (
          <ViewEmpty title={t("shell.noRegistrations")} description={registryProjects.map(({ name }) => name).join(", ")}
            action={manageable && <Button ref={emptyTrigger} variant="outline" onClick={event => openProjectDialog("manage", { trigger: event.currentTarget })}><FolderCog aria-hidden />{t("project.manage")}</Button>} />
        )
          : <ViewEmpty title={t("shell.noProjects")} />;
  } else {
    content = (
      <current.Page session={session} installation={installation} account={account} workspace={workspace} actions={actions} all={all} selected={selected} shown={shown}
        selectionKey={all ? ALL_PROJECTS : selected?.project.id} testForm={testForm} setTestForm={setTestForm} resources={{ view: resourceView, setView: setResourceView }}
        openLogs={openLogs} openView={openView} rolesProject={address.rolesProject} openProjectDialog={manageable ? openProjectDialog : null} />
    );
  }

  return (
    <LiveChanges value={workspace.changes}>
      <WorktreeActionProvider snapshots={projects} controlsFor={actions.controlsFor} access={access} aggregate={all} setError={workspace.setError}>
        <SidebarProvider open={sidebarOpen} onOpenChange={changeSidebar} style={{ "--sidebar-width": "13rem" } as CSSProperties}>
          <ShellCommands workspace={workspace} views={views} onOpenView={openView} onChooseProject={chooseProject} onChooseWorktree={chooseWorktree}
            current={paletteWorktree} openProjectDialog={manageable ? openProjectDialog : null} mayCreateProject={creatable} theme={theme} onSignOut={onSignOut} />
          <AppSidebar views={sidebarViews} view={view} onOpen={openView}
            scope={!current.ofProjects ? t(current.label) : all ? t("projectSwitcher.all") : selected?.project.name ?? t("projectSwitcher.none")} />
          <main className="min-w-0 flex-1">
            <AppHeader title={t(current.label)} titleRef={heading} open={session.kind === "open"} failure={refreshFailure}
              project={current.ofProjects && projects.length > 0 && (
                <ProjectCombobox projects={projects} groups={registryProjects} views={registryViews} value={all ? ALL_PROJECTS : selected?.project.id ?? null} triggerRef={projectTrigger}
                  onChoose={chooseProject} onRefresh={workspace.refreshList} onManage={manageable ? () => openProjectDialog("manage", { trigger: projectTrigger.current }) : undefined} />
              )}
              menu={<UserMenu who={who} summary={loading ? undefined : dashboardSummary(locale, workspace.runningCount, projects.length)} theme={theme} onSecurity={views.some(({ id }) => id === "security") ? () => openView("security") : undefined} onSignOut={onSignOut} />} />
            <ShellBanners open={session.kind === "open"} workspace={workspace} />
            <div className="mx-auto grid max-w-[1460px] min-w-0 grid-cols-1 gap-4 px-3 py-4 sm:px-4 lg:px-6">
              <ShellAlerts workspace={workspace} ofProjects={current.ofProjects} removed={removed} />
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

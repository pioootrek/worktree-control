"use client";

import { FolderCog } from "lucide-react";
import { type CSSProperties, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { SidebarProvider } from "@/components/ui/sidebar";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { offered } from "@/features/configuration/configuration-model";
import { EmptyState } from "@/features/dashboard/empty-state";
import { ALL_PROJECTS } from "@/features/dashboard/project-navigation";
import { useProjectSelection } from "@/features/dashboard/project-selection";
import { selectionOf } from "@/features/dashboard/refresh-plan";
import { useTheme } from "@/features/dashboard/theme-toggle";
import { useWorkspace } from "@/features/dashboard/use-dashboard";
import type { WorkspaceSession } from "@/features/dashboard/workspace-session";
import { LiveChanges } from "@/features/events/live-changes";
import { UnsavedChangesProvider, useLeaveGuard } from "@/features/navigation/unsaved-changes";
import { viewOf } from "@/features/projects/registry-claims";
import { WorktreeActionProvider, type WorktreeTarget } from "@/features/projects/worktree-action-host";
import { dashboardSummary } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { readStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { AppHeader } from "./app-header";
import { AppSidebar } from "./app-sidebar";
import { RestoreElsewhere } from "./backups-page";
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
import { existsFor, firstView, VIEWS } from "./views";
import { withRemoteHistory } from "./workers-page";

const SIDEBAR_STORAGE = "sidebar";

/**
 * The frame around every view, for one session, whoever signed in: mount it anew for another session, so that no draft,
 * dialog or late answer of the one before remains.
 */
export function WorkspaceShell({ session, who, onSignOut }: {
  session: WorkspaceSession;
  /** Who is signed in, or how. */
  who: string;
  onSignOut?: () => void;
}) {
  const { t, locale } = useI18n();
  const theme = useTheme();
  /** Nobody signs in, which the frame says all the time. */
  const openMode = session.credential.kind === "open";
  const { guard, dialog: unsavedDialog } = useLeaveGuard();
  const { leave } = guard;
  const [address, openAddress] = useViewAddress(guard);
  /** The view of an address that names none; what the session may use is known only after its first read. */
  const [unnamed, setUnnamed] = useState<ViewId>("worktrees");
  const view = address.view ?? unnamed;
  const current = VIEWS.find(({ id }) => id === view)!;
  const { choice, choose, keep } = useProjectSelection(session.accountId === null);
  /** The project a link names; Knowledge, System, Accounts and Roles have none. */
  const linked = current.ofProjects ? address.project : null;
  const wanted = useMemo(() => [linked, choice].filter(id => id !== null), [choice, linked]);
  const [testForm, setTestForm] = useState<string | null>(null);
  /** An accepted restore stops the controller on purpose, so its silence is no failure. */
  const [restoring, setRestoring] = useState(false);
  /** This tab asked for a restore whose end is not known. */
  const [restoreFollowed, setRestoreFollowed] = useState(false);
  const onRestoring = useCallback((stopping: boolean | null, followed: boolean) => {
    if (stopping !== null) setRestoring(stopping);
    setRestoreFollowed(followed);
  }, []);
  const [resourceView, setResourceView] = useState("storage");
  const [sidebarOpen, setSidebarOpen] = useState(() => readStoredValue(window.localStorage, SIDEBAR_STORAGE) !== "collapsed");
  const changeSidebar = useCallback((open: boolean) => {
    setSidebarOpen(open);
    writeStoredValue(window.localStorage, SIDEBAR_STORAGE, open ? "expanded" : "collapsed");
  }, []);

  const workspace = useWorkspace(session, { section: view, wanted, testForm, diagnostics: view === "system" });
  const actions = useWorkspaceActions(workspace);
  const { data, access, loading, knowledge, projectsListed, projectsUnavailable, incompleteProjects, registryProjects, registryViews, refreshFailure } = workspace;
  const { projects } = data;
  const { all, selected: selectedId } = useMemo(() => selectionOf(wanted, projects.map(({ project }) => project.id)), [projects, wanted]);
  const selected = all ? undefined : projects.find(({ project }) => project.id === selectedId) ?? projects[0];
  /** The registration on screen, or `ALL_PROJECTS`; null while none is listed. */
  const onScreen = all ? ALL_PROJECTS : selected?.project.id ?? null;
  const shown = useMemo(() => (all ? projects : selected ? [selected] : []), [all, projects, selected]);

  // Nothing is offered to an account before its rights are known.
  const undescribed = session.accountId !== null && loading && knowledge === null;
  const views = useMemo(() => (undescribed ? [] : VIEWS.filter(def => existsFor(def, access) && def.offered(access))), [access, undescribed]);
  const sidebarViews = useMemo(() => views.filter(({ inUserMenu }) => !inUserMenu), [views]);
  const first = undescribed ? unnamed : firstView(views);
  if (first !== unnamed) setUnnamed(first);

  /** The registration on screen as last listed, to say so when another one takes its place because it is gone. */
  const [shownAs, setShownAs] = useState<{ id: string; name: string } | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);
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
  /** Knowledge was opened to search, and its search field has not taken the focus yet. */
  const awaitedSearch = useRef(false);
  const open = useCallback((next: ViewId, project: string | null, details: Parameters<OpenView>[1] = {}) => {
    forgetFocus();
    awaitedSearch.current = false;
    openAddress(next, { ...details, project: VIEWS.some(({ id, ofProjects }) => id === next && ofProjects) ? project : null }, current.ofProjects ? onScreen : null);
  }, [current, forgetFocus, onScreen, openAddress]);
  /** Opens a view about the project on screen. Before the list is read, what the address names stays in it. */
  const openView = useCallback<OpenView>((next, details) => {
    const go = () => {
      if (onScreen !== null) keep(onScreen);
      open(next, onScreen ?? linked, details);
    };
    if (next === view) go(); else leave(go);
  }, [keep, leave, linked, onScreen, open, view]);
  const openProject = useCallback((next: ViewId, project: string) => {
    const go = () => {
      setRemoved(null);
      choose(project);
      open(next, project);
    };
    if (next === view && project === onScreen) go(); else leave(go);
  }, [choose, leave, onScreen, open, view]);
  const chooseProject = useCallback((project: string) => { point(null); openProject(view, project); }, [openProject, point, view]);
  const signOut = useMemo(() => onSignOut && (() => leave(onSignOut)), [leave, onSignOut]);
  const chooseWorktree = useCallback((target: WorktreeTarget) => {
    if (all) openView("worktrees");
    else openProject("worktrees", target.registrationId);
    point(target);
  }, [all, openProject, openView, point]);

  const searchKnowledge = useCallback(() => {
    openView("knowledge", { knowledgeTab: "memory" });
    awaitedSearch.current = true;
  }, [openView]);
  const takeSearchFocus = useCallback(() => {
    const awaited = awaitedSearch.current;
    awaitedSearch.current = false;
    return awaited;
  }, []);

  /** The registration whose log console takes focus once it is on the page. */
  const awaitedLogs = useRef<string | null>(null);
  const openLogs = (registrationId: string) => {
    awaitedLogs.current = registrationId;
    openProject("logs", registrationId);
  };
  useEffect(() => {
    if (view !== "logs" || awaitedLogs.current === null || awaitedLogs.current !== onScreen) return;
    const frame = requestAnimationFrame(() => {
      const title = document.querySelector<HTMLElement>("[data-logs-dashboard] [data-log-console] h3");
      if (title) { title.focus(); awaitedLogs.current = null; }
    });
    return () => cancelAnimationFrame(frame);
  }, [view, onScreen, loading, projects]);

  /** What a session that lists no registration still has here: values by the registration's ID, and the Vault's key. */
  const useful = access.limited && ((view === "configuration" || view === "vault") && (offered(access.any("secrets:read")) || offered(access.any("secrets:write")))
    || view === "vault" && offered(access.installation("vault:recover")));
  /** Not while they are loading or no longer offered, as after the account lost its permission. */
  const backupsShown = view === "backups" && !loading && views.includes(current);
  let content: ReactNode;
  if (loading) {
    content = <ViewLoading shape="table" label={t("dashboard.connecting")} />;
  } else if (!views.includes(current)) {
    const name = t(current.label);
    content = <ViewEmpty title={current.permission && existsFor(current, access) ? t("shell.viewDenied", { view: name, permission: current.permission }) : t("shell.viewAbsent", { view: name })} />;
  } else {
    const without = current.ofProjects && projects.length === 0 && !useful;
    // An empty registry answer offers registration; a refused or incomplete one is not an empty installation.
    const missing = !without || projectsUnavailable || incompleteProjects.length > 0 ? null
      : creatable ? <EmptyState buttonRef={emptyTrigger} onAdd={trigger => openProjectDialog("create", { trigger })} onManage={trigger => openProjectDialog("manage", { trigger })} />
        : registryProjects.length > 0 ? (
          <ViewEmpty title={t("shell.noRegistrations")} description={registryProjects.map(({ name }) => name).join(", ")}
            action={manageable && <Button ref={emptyTrigger} variant="outline" onClick={event => openProjectDialog("manage", { trigger: event.currentTarget })}><FolderCog aria-hidden />{t("project.manage")}</Button>} />
        )
          : <ViewEmpty title={t("shell.noProjects")} />;
    // What was sent to a project's workers can be read without a registration of it.
    const shows = !without || (view === "workers" && withRemoteHistory(registryProjects, access).length > 0);
    content = (
      <>
        {missing}
        {shows && (
          <current.Page session={session} workspace={workspace} actions={actions} all={all} selected={selected} shown={shown}
            selectionKey={all ? ALL_PROJECTS : selected?.project.id} testForm={testForm} setTestForm={setTestForm} resources={{ view: resourceView, setView: setResourceView }}
            openLogs={openLogs} openView={openView} takeSearchFocus={takeSearchFocus} rolesProject={address.rolesProject} onRestoring={onRestoring} openProjectDialog={manageable ? openProjectDialog : null} />
        )}
      </>
    );
  }

  return (
    <LiveChanges value={workspace.changes}>
      <WorktreeActionProvider snapshots={projects} controlsFor={actions.controlsFor} access={access} aggregate={all} setError={workspace.setError}>
        <SidebarProvider open={sidebarOpen} onOpenChange={changeSidebar} style={{ "--sidebar-width": "13rem" } as CSSProperties}>
          <ShellCommands workspace={workspace} views={views} onOpenView={openView} onSearchKnowledge={view !== "knowledge" && views.some(({ id }) => id === "knowledge") ? searchKnowledge : null} onChooseProject={chooseProject} onChooseWorktree={chooseWorktree}
            current={paletteWorktree} openProjectDialog={manageable ? openProjectDialog : null} mayCreateProject={creatable} theme={theme} onSignOut={signOut} />
          <AppSidebar views={sidebarViews} view={view} onOpen={openView}
            scope={!current.ofProjects ? t(current.label) : all ? t("projectSwitcher.all") : selected?.project.name ?? t("projectSwitcher.none")} />
          {/* On a phone the notice lies over the end of the page: the last control has to come out from under it. */}
          <main className={cn("min-w-0 flex-1", workspace.notice && !workspace.error && "max-sm:pb-28")}>
            <AppHeader title={t(current.label)} titleRef={heading} open={openMode} failure={restoring ? null : refreshFailure} restoring={restoring}
              project={current.ofProjects && projects.length > 0 && (
                <ProjectCombobox projects={projects} groups={registryProjects} views={registryViews} value={all ? ALL_PROJECTS : selected?.project.id ?? null} triggerRef={projectTrigger}
                  onChoose={chooseProject} onRefresh={workspace.refreshList} onManage={manageable ? () => openProjectDialog("manage", { trigger: projectTrigger.current }) : undefined} />
              )}
              menu={<UserMenu who={who} summary={loading ? undefined : dashboardSummary(locale, workspace.runningCount, projects.length)} theme={theme} onSecurity={views.some(({ id }) => id === "security") ? () => openView("security") : undefined} onSignOut={signOut} />} />
            <ShellBanners open={openMode} workspace={workspace} />
            <div className="mx-auto grid max-w-[1460px] min-w-0 grid-cols-1 gap-4 px-3 py-4 sm:px-4 lg:px-6">
              <ShellAlerts workspace={workspace} ofProjects={current.ofProjects} removed={removed} restoring={restoring} onBackups={view === "backups" ? null : () => openView("backups")}
                notFound={!loading && !projectsUnavailable && incompleteProjects.length === 0 && removed === null && linked !== null && linked !== onScreen} />
              <UnsavedChangesProvider value={guard}>{content}</UnsavedChangesProvider>
            </div>
          </main>
          <ShellNotice workspace={workspace} />
          {restoreFollowed && !backupsShown && <RestoreElsewhere workspace={workspace} onRestoring={onRestoring} />}
          {dialog}
          {unsavedDialog}
        </SidebarProvider>
      </WorktreeActionProvider>
    </LiveChanges>
  );
}

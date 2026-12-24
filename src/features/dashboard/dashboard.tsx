"use client";
import { UserSchedulesDialog } from "@/features/backups/user-schedules-dialog";
import { BackupsDialog } from "@/features/backups/backups-dialog";
import { InstallationAccountsDialog } from "@/features/account-admin/installation-accounts-dialog";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { EmptyState } from "@/features/dashboard/empty-state";
import { useTheme } from "@/features/dashboard/theme-toggle";
import { McpStatusDialog } from "@/features/mcp/mcp-status-dialog";
import { ProjectCard } from "@/features/projects/project-card";
import { ProjectManagementDialog } from "@/features/projects/project-management-dialog";
import { projectRegistrations, type ClaimedRegistrationStatus, type ProjectId } from "@/features/projects/project-reads-client";
import type { RegistrationView } from "@/features/projects/registry-claims";
import { useClaimRenewal } from "@/features/projects/use-claim-renewal";
import { useRegistrationActions } from "@/features/projects/use-registration-actions";
import { offered, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { useConfigurationSession, type ConfigurationControls } from "@/features/configuration/use-configuration-session";
import { CapacityDialog } from "@/features/runtime/capacity-dialog";
import { LiveChanges } from "@/features/events/live-changes";
import { useSystemSession } from "@/features/system/system-session";
import { LogsDashboard } from "@/features/logs/logs-dashboard";
import { ResourcesDashboard } from "@/features/storage/resources-dashboard";
import { TestsDashboard } from "@/features/verification/tests-dashboard";
import { TelemetryDashboard } from "@/features/telemetry/telemetry-dashboard";
import { TestQueueDialog } from "@/features/verification/test-queue-dialog";
import { useTestRunSession } from "@/features/verification/test-run-session";
import { ownReservation } from "@/features/verification/own-reservation";
import type { EnqueueControls } from "@/features/verification/test-panel";
import { dashboardSummary, type TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, CheckCircle2, FolderCog, Gauge, Languages, LoaderCircle, LogOut, Moon, Radio, Settings2, Sun, TestTube2, Users, X } from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ProjectNavigation, projectSections, type ProjectSection } from "./project-navigation";
import { ProjectSwitcher } from "./project-switcher";
import { AllProjectsWorktrees } from "@/features/projects/all-projects-worktrees";
import { ALL_PROJECTS, useProjectSelection } from "./project-selection";
import { OPEN_ACCESS } from "./installation-session";
import { useInstallationSession } from "./use-installation-session";
import { KnowledgeDashboard } from "@/features/knowledge/knowledge-dashboard";
import { DevVaultDashboard } from "@/features/dev-vault/dev-vault-dashboard";
import { AccessTokenForm } from "./access-token-form";
import { UNKNOWN_MCP_STATUS } from "./defaults";
import { refreshFailureHidesProjects, type RefreshFailure, useWorkspace } from "./use-dashboard";

type SystemDialog = "capacity" | "queue" | "mcp" | "backups" | "user-backups" | "accounts";

/**
 * One opening of the project management dialog, for one session. `sequence` grows with every opening and keys the
 * dialog, so each opening starts from its own initial target without a draft of an earlier one. `trigger` is the
 * control that asked, when it can take focus back; otherwise focus returns to `origin`'s stable trigger.
 */
interface ProjectDialogState {
  session: number;
  sequence: number;
  open: boolean;
  action: "create" | "manage" | "detach";
  registrationId: string | null;
  /**
   * The registration's parent in the registry read behind its card, or null when that read showed it parentless or
   * did not show it. The dialog reads this project again and confirms only what that read shows; without a parent it
   * locates the registration in its own list.
   */
  projectId: ProjectId | null;
  origin: "project" | "system";
  trigger: HTMLElement | null;
}

/** The log view offers a stopped server's lines when a discovery shows a launch or failed; without any, it is not known. */
const forLogs = (snapshot: ConfiguredSnapshot): ConfiguredSnapshot =>
  snapshot.discovery.result === null ? { ...snapshot, discovery: { ...snapshot.discovery, result: "unavailable" } } : snapshot;

const REFRESH_FAILURE_TEXT: Record<RefreshFailure, TranslationKey> = {
  refused: "dashboard.refresh.refused",
  unavailable: "dashboard.refresh.unavailable",
  untrusted: "dashboard.refresh.untrusted",
  notLoaded: "dashboard.refresh.notLoaded",
  stale: "dashboard.refresh.stale",
  connectionLost: "dashboard.connectionLost",
};

export function Dashboard() {
  const { locale, setLocale, t } = useI18n();
  const [section, setSection] = useState<ProjectSection>("worktrees");
  const [resourceView, setResourceView] = useState("storage");
  /** The registration whose test form is open. */
  const [testForm, setTestForm] = useState<string | null>(null);
  const { selectedProjectId, selectProject } = useProjectSelection();
  const allProjects = selectedProjectId === ALL_PROJECTS;
  const { session, token, generation: sessionGeneration, accessRequired, userBackupsSession, signIn, signOut } = useInstallationSession();
  const workspace = useWorkspace(session, { section, all: allProjects, selected: selectedProjectId, testForm, diagnostics: section === "resources" && resourceView === "sessions" });
  // Without a session the page waits for the first probe, or shows the sign-in form.
  const loading = session ? workspace.loading : accessRequired === null;
  const { mcpDiagnostics, refreshMcpDiagnostics, data, access, changes, observedAt, projectsUnavailable, incompleteProjects, registryParents, registryViews, refreshFailure, error, notice, notify, dismissNotice, setError, runningCount, knowledge, knowledgeChange, projectsListed, refreshProjects, refreshRegistration, refreshConfiguration, refreshWorktrees, refreshTests, refreshSystem } = workspace;
  useEffect(() => {
    const sync = () => {
      const view = new URLSearchParams(window.location.search).get("view");
      setSection(projectSections.find(item => item.id === view)?.id ?? "worktrees");
    };
    const timer = setTimeout(sync, 0);
    window.addEventListener("popstate", sync);
    return () => { clearTimeout(timer); window.removeEventListener("popstate", sync); };
  }, []);
  /**
   * A control that took focus back from project management and may leave with the change the dialog reported, such
   * as a detached registration's card or the empty state after a registration was added. Cleared when focus moves on,
   * when another dialog opens, or when the project or section changes.
   */
  const focusFallback = useRef<{ session: number; target: HTMLElement } | null>(null);
  /**
   * The system dialogs and the project management dialog belong to one session.
   * `sessionGeneration` changes exactly when a session starts, ends or is
   * refused: a sign-out, a refused credential, a change to open mode or a new
   * sign-in, even with the same token. A dialog state recorded for an older
   * generation reads as closed, and each dialog is keyed by the generation, so
   * no draft, path, directory listing or error of the old session stays.
   * Callbacks carry the generation of the render that created them: a late
   * answer of a discarded dialog can neither open nor close a newer session's
   * dialog, and its focus return leaves focus where the next view put it.
   */
  const [projectDialogState, setProjectDialogState] = useState<ProjectDialogState | null>(null);
  const projectDialog = projectDialogState?.session === sessionGeneration ? projectDialogState : null;
  /**
   * Project management needs this session's credential and tab binding, and is offered only after this session's
   * registry list succeeded, even when it released no registration. Without them no trigger is shown and nothing
   * opens. An opened dialog stays while the binding does: it reads the registry itself, so a later failed refresh of
   * the list does not discard its draft.
   */
  const projectManagement = knowledge !== null && projectsListed;
  // Claim and runtime actions of every registration: the shared operations under this session's own credential and
  // the tab's coordination handle.
  const resolveDetail = useCallback(async (registrationId: string, signal?: AbortSignal): Promise<ClaimedRegistrationStatus | null> => {
    const projectId = registryParents.get(registrationId);
    // A registration of no project carries its claim fields in the list; there is no detail to read for it.
    if (!knowledge || !projectId) return null;
    const result = await projectRegistrations(knowledge.credential, projectId, { tab: knowledge.coordination, ...(signal ? { signal } : {}) });
    const found = result.registrations.find(entry => entry.registrationId === registrationId);
    return found && "selectedWorktreePath" in found ? found : null;
  }, [knowledge, registryParents]);
  const { controlsFor, renewOwn } = useRegistrationActions({
    credential: knowledge?.credential ?? null, tab: knowledge?.coordination ?? null, views: registryViews,
    notify, onChanged: refreshRegistration, onSessionLost: knowledge?.onSessionLost ?? refreshProjects, resolveDetail,
  });
  // Configuration, profiles and presets (D3-6) of every registration: the shared operations under the same credential and
  // binding.
  const configurationSession = useConfigurationSession({
    credential: knowledge?.credential ?? null, tab: knowledge?.coordination ?? null,
    notify, onChanged: refreshConfiguration, onSessionLost: knowledge?.onSessionLost ?? refreshProjects,
  });
  const configurationFor = (registrationId: string): ConfigurationControls => ({
    session: configurationSession, access: access.configuration(registrationId), mappingVersion: id => registryViews.get(id)?.mappingVersion ?? null,
  });
  // Test runs and the queue (D3-7): the shared operations under the same credential and binding. The tab's coordination
  // session originates every run it enqueues and alone may cancel it; an enqueue presents this session's exact own
  // claim only when it pins the run's worktree.
  const testRunSession = useTestRunSession({
    credential: knowledge?.credential ?? null, tab: knowledge?.coordination ?? null,
    notify, onChanged: refreshTests, onSessionLost: knowledge?.onSessionLost ?? refreshProjects,
  });
  // Storage, the server limit, runtime logs, directories and Godot Web (D3-8a): the shared operations under the same
  // credential and binding.
  const systemSession = useSystemSession({
    credential: knowledge?.credential ?? null, tab: knowledge?.coordination ?? null,
    notify, onChanged: refreshSystem, onSessionLost: knowledge?.onSessionLost ?? refreshProjects,
  });
  const enqueue = useMemo<EnqueueControls>(() => ({
    session: testRunSession,
    reservation: (registrationId, worktreePath) => ownReservation(registryViews.get(registrationId), worktreePath, () => resolveDetail(registrationId)),
  }), [registryViews, resolveDetail, testRunSession]);
  // Own claims are renewed only while the user works (a click or a key press), and only in a live session. An archived
  // project's claims are never renewed; they may only be released.
  const renewable = (view: RegistrationView) => !view.archived && offered(access.project(view.registrationId, "claims:manage"));
  useClaimRenewal({ views: registryViews, enabled: knowledge !== null, allowed: renewable, renew: renewOwn });
  const projectDialogOpen = knowledge !== null && projectDialog?.open === true;
  const [systemDialogState, setSystemDialogState] = useState<{ session: number; kind: SystemDialog } | null>(null);
  const systemDialog = systemDialogState?.session === sessionGeneration ? systemDialogState.kind : null;
  const openSystemDialog = (kind: SystemDialog) => setSystemDialogState({ session: sessionGeneration, kind });
  /**
   * Opens or closes `kind` for this render's session. Generations only grow, so
   * a dialog recorded for a newer session is never changed by an older render's
   * callback, and a close never closes a different dialog.
   */
  const changeSystemDialog = (kind: SystemDialog) => (next: boolean) => setSystemDialogState(current => {
    if (current && current.session > sessionGeneration) return current;
    if (next) return { session: sessionGeneration, kind };
    return current?.kind === kind ? null : current;
  });
  /**
   * Starts one opening of project management for this render's session. Like `changeSystemDialog`, an older render's
   * callback never replaces the state of a newer session.
   */
  const openProjectDialog = (action: ProjectDialogState["action"], origin: ProjectDialogState["origin"], options: { registrationId?: string; projectId?: ProjectId | null; trigger?: HTMLElement } = {}) => {
    if (!projectManagement) return;
    focusFallback.current = null;
    setProjectDialogState(current => current && current.session > sessionGeneration ? current : {
      session: sessionGeneration, sequence: (current?.sequence ?? 0) + 1, open: true, action, origin,
      registrationId: options.registrationId ?? null, projectId: options.projectId ?? null, trigger: options.trigger ?? null,
    });
  };
  /** Opens or closes one opening only: a late callback of an earlier opening or session changes nothing. */
  const changeProjectDialog = (sequence: number) => (next: boolean) => setProjectDialogState(current =>
    current && current.session === sessionGeneration && current.sequence === sequence ? { ...current, open: next } : current);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [systemOpen, setSystemOpen] = useState(false);
  const systemTrigger = useRef<HTMLButtonElement>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const emptyAddTrigger = useRef<HTMLButtonElement>(null);
  const pendingLogFocus = useRef<string | null>(null);
  /** The generation on screen, read by a discarded dialog's focus return after its unmount. */
  const currentSession = useRef(sessionGeneration);
  useEffect(() => { currentSession.current = sessionGeneration; }, [sessionGeneration]);
  /** Read when a dialog closes, never during render. */
  const shouldReturnFocus = () => {
    // A dialog discarded with its session leaves focus where the next view put it, such as the sign-in field.
    const focused = document.activeElement;
    return currentSession.current === sessionGeneration || !focused || focused === document.body;
  };
  const returnToSystem = () => {
    if (shouldReturnFocus()) systemTrigger.current?.focus();
  };
  const returnToProject = () => {
    if (shouldReturnFocus()) (projectTrigger.current ?? emptyAddTrigger.current ?? systemTrigger.current)?.focus();
  };
  /** Called from the dialog's focus return only: it reads and writes refs, so render never invokes it. */
  const returnFromProjectDialog = (state: ProjectDialogState) => {
    if (!shouldReturnFocus()) return;
    const target = state.trigger;
    if (!target?.isConnected || target.getClientRects().length === 0) {
      if (state.origin === "system") returnToSystem();
      else returnToProject();
      return;
    }
    target.focus();
    const watch = { session: state.session, target };
    focusFallback.current = watch;
    const moved = (event: FocusEvent) => {
      if (event.relatedTarget === null) return;
      target.removeEventListener("focusout", moved);
      if (focusFallback.current === watch) focusFallback.current = null;
    };
    target.addEventListener("focusout", moved);
  };
  // The refresh after a change removed the control focus returned to: focus moves to a stable trigger of the same
  // session instead of staying on the page body. Focus the user already moved elsewhere stays.
  useEffect(() => {
    const watch = focusFallback.current;
    if (!watch || watch.target.isConnected) return;
    focusFallback.current = null;
    if (watch.session !== sessionGeneration) return;
    const focused = document.activeElement;
    if (focused && focused !== document.body) return;
    (projectTrigger.current ?? emptyAddTrigger.current ?? systemTrigger.current)?.focus();
  }, [data.projects, sessionGeneration]);
  const { dark, toggle: toggleTheme } = useTheme();
  // Unknown until its first read answered: an unread state is not an unavailable one.
  const mcpUnavailable = !loading && !accessRequired && (data.mcp?.phase === "stopped" || data.mcp?.phase === "unknown");
  const mcp = data.mcp ?? UNKNOWN_MCP_STATUS;
  const selectedSnapshot = data.projects.find(({ project }) => project.id === selectedProjectId) ?? data.projects[0];
  const shown = allProjects ? data.projects : selectedSnapshot ? [selectedSnapshot] : [];
  /** Another selection mounts the view anew, without the filters and details of the one before. */
  const viewKey = allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id;
  /** Adding a project is offered apart from managing the listed ones. */
  const projectCreation = projectManagement && offered(access.installation("projects:create"));

  const selectSection = (next: ProjectSection) => {
    focusFallback.current = null;
    setSection(next);
    const url = new URL(window.location.href);
    if (next === "worktrees") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    if (next !== "knowledge") {
      for (const key of ["knowledgeProject", "knowledgeTab", "record", "knowledgeEditor"]) url.searchParams.delete(key);
    }
    if (url.href !== window.location.href) window.history.pushState(null, "", url);
    window.scrollTo({ top: 0, behavior: "instant" });
  };
  const openFailedLogs = (projectId: string) => {
    pendingLogFocus.current = projectId;
    selectProject(projectId);
    selectSection("logs");
  };
  useEffect(() => {
    if (section !== "logs" || pendingLogFocus.current !== selectedProjectId) return;
    const frame = requestAnimationFrame(() => {
      const heading = document.querySelector<HTMLElement>("[data-logs-dashboard] [data-log-console] h3");
      if (heading) { heading.focus(); pendingLogFocus.current = null; }
    });
    return () => cancelAnimationFrame(frame);
  }, [section, selectedProjectId, loading, data.projects]);

  const sectionLabel = t(projectSections.find((item) => item.id === section)!.label);

  return (
    <LiveChanges value={changes}>
    <SidebarProvider style={{ "--sidebar-width": "13.5rem" } as CSSProperties}>
      <ProjectNavigation section={section} projectName={allProjects ? t("projectSwitcher.all") : selectedSnapshot?.project.name} onSelect={selectSection} />
      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex min-h-14 min-w-0 flex-wrap items-center justify-between gap-x-1.5 border-b border-border bg-background/95 px-2 py-1 backdrop-blur-xl sm:gap-x-3 sm:px-5 lg:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
            <SidebarTrigger aria-label={t("dashboard.toggleNavigation")} />
            {section !== "knowledge" && data.projects.length > 0 ? (
              <ProjectSwitcher triggerRef={projectTrigger} projects={data.projects.map(({ project }) => project)} selectedProjectId={allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id ?? null} onSelect={(id) => { focusFallback.current = null; selectProject(id); window.scrollTo({ top: 0, behavior: "instant" }); }} onAddProject={projectCreation ? () => openProjectDialog("create", "project") : undefined} />
            ) : null}
            <h1 className={section !== "knowledge" && data.projects.length > 0 ? "sr-only sm:not-sr-only sm:min-w-0 sm:truncate sm:border-l sm:border-border sm:pl-3 sm:text-lg sm:font-semibold" : "min-w-0 truncate text-base font-semibold sm:text-lg"}>{sectionLabel}</h1>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <DropdownMenu open={systemOpen} onOpenChange={setSystemOpen}>
              <DropdownMenuTrigger asChild><Button ref={systemTrigger} variant="ghost" size="sm" aria-label={t("layout.system")} className="px-2 sm:px-3"><Gauge aria-hidden /><span className="hidden sm:inline">{t("layout.system")}</span>{(error || refreshFailure || mcpUnavailable) && <span className="size-2 rounded-full bg-destructive" aria-hidden />}</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64" onCloseAutoFocus={(event) => { if (systemDialog || projectDialogOpen) event.preventDefault(); }}>
                {!loading && !accessRequired && <DropdownMenuLabel>{dashboardSummary(locale, runningCount, data.projects.length)}</DropdownMenuLabel>}
                {projectManagement && <DropdownMenuItem onSelect={() => openProjectDialog("manage", "system")}><FolderCog aria-hidden />{t("project.manage")}</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => openSystemDialog("capacity")}><Gauge aria-hidden />{t("capacity.openSettings")}<span className="ml-auto tabular-nums text-muted-foreground">{!data.capacity ? "—" : data.capacity.enabled ? `${data.capacity.used}/${data.capacity.limit}` : data.capacity.used}</span></DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSystemDialog("queue")}><TestTube2 aria-hidden />{t("tests.openSettings")}<span className="ml-auto tabular-nums text-muted-foreground">{data.testQueue.status ? `${data.testQueue.status.running}/${data.testQueue.status.limit}${data.testQueue.status.queued ? ` +${data.testQueue.status.queued}` : ""}` : "—"}</span></DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSystemDialog("user-backups")}><Gauge aria-hidden />{t("userBackups.title")}</DropdownMenuItem>
                {token.startsWith("wsi_") && <DropdownMenuItem onSelect={() => openSystemDialog("backups")}><Gauge aria-hidden />{t("backups.title")}</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => openSystemDialog("accounts")}><Users aria-hidden />{t("accountAdmin.title")}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSystemDialog("mcp")}><Radio aria-hidden />{t("mcp.openStatus")}<span className="ml-auto text-muted-foreground">{data.mcp ? t(`mcp.phase.${data.mcp.phase}`) : "—"}</span></DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu open={preferencesOpen} onOpenChange={setPreferencesOpen}>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" aria-label={t("layout.preferences")} className="px-2 sm:px-3"><Settings2 aria-hidden /><span className="hidden sm:inline">{t("layout.preferences")}</span></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuItem onSelect={() => setLocale(locale === "pl" ? "en" : "pl")}><Languages aria-hidden />{t("language.label")}</DropdownMenuItem>
                <DropdownMenuItem onSelect={toggleTheme}>{dark ? <Sun aria-hidden /> : <Moon aria-hidden />}{dark ? t("theme.light") : t("theme.dark")}</DropdownMenuItem>
                {token && token !== OPEN_ACCESS && <><DropdownMenuSeparator /><DropdownMenuItem onSelect={signOut}><LogOut aria-hidden />{t("access.signOut")}</DropdownMenuItem></>}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          {section !== "knowledge" && data.projects.length > 0 && <p className="w-full truncate px-2 pb-0.5 text-xs font-medium text-muted-foreground sm:hidden">{sectionLabel}</p>}
        </header>
        {/*
          User backups keeps its own credential and storage: it starts without an initial credential and restores only
          its own saved one, and only while a session is active. Opened while the dashboard loads or asks for sign-in,
          it restores nothing; one can still be typed. The dialog is recreated whenever the session discards it.
        */}
        {systemDialog === "user-backups" && <UserSchedulesDialog key={`user-backups:${sessionGeneration}:${userBackupsSession}`} token="" restore={Boolean(token) && !loading && !accessRequired} onOpenChange={changeSystemDialog("user-backups")} returnFocus={returnToSystem} />}
        {systemDialog === "accounts" && <InstallationAccountsDialog key={`accounts:${sessionGeneration}`} token={token} openAccess={OPEN_ACCESS} onOpenChange={changeSystemDialog("accounts")} returnFocus={returnToSystem} />}
        {systemDialog === "backups" && <BackupsDialog key={`backups:${sessionGeneration}`} token={token} open onOpenChange={changeSystemDialog("backups")} returnFocus={returnToSystem} />}
        <CapacityDialog key={`capacity:${sessionGeneration}`} status={data.capacity} session={systemSession} open={systemDialog === "capacity"} onOpenChange={changeSystemDialog("capacity")} returnFocus={returnToSystem} />
        <TestQueueDialog key={`queue:${sessionGeneration}`} queue={data.testQueue} session={testRunSession} open={systemDialog === "queue"} onOpenChange={changeSystemDialog("queue")} returnFocus={returnToSystem} />
        <McpStatusDialog key={`mcp:${sessionGeneration}`} status={mcp} open={systemDialog === "mcp"} onOpenChange={changeSystemDialog("mcp")} returnFocus={returnToSystem} />
        {/*
          The one project management dialog: Add project, Manage projects and a card's detach all open it. It reads the
          registry itself on opening, with this session's credential and tab binding, and reports a change it made,
          which re-reads this session's bootstrap and nothing for a replaced one.
        */}
        {knowledge && projectDialog && (
          <ProjectManagementDialog
            key={`project-management:${sessionGeneration}:${projectDialog.sequence}`}
            open={projectDialog.open}
            onOpenChange={changeProjectDialog(projectDialog.sequence)}
            credential={knowledge.credential}
            coordination={knowledge.coordination}
            onSessionLost={knowledge.onSessionLost}
            onChanged={refreshProjects}
            returnFocus={() => returnFromProjectDialog(projectDialog)}
            initialAction={projectDialog.action}
            {...(projectDialog.registrationId === null ? {} : { initialRegistrationId: projectDialog.registrationId })}
            {...(projectDialog.projectId === null ? {} : { initialProjectId: projectDialog.projectId })}
          />
        )}
        {token === OPEN_ACCESS && <p className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs font-medium text-destructive sm:px-5">{t("access.openMode", { listen: data.listen ?? "—" })}</p>}
        {mcpUnavailable && <p className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs font-medium text-destructive sm:px-5">{t("layout.mcpUnavailable", { state: t(`mcp.phase.${mcp.phase}`) })}</p>}

        <div className="mx-auto max-w-[1460px] px-3 py-4 sm:px-5 sm:py-5 lg:px-6">

        <div role="status" aria-live="polite" aria-atomic="true" className="fixed right-4 bottom-4 z-40 w-[calc(100%-2rem)] max-w-sm">
          {!error && notice && (
            <Alert variant="success" role="presentation" className="shadow-lg">
              <CheckCircle2 aria-hidden />
              <AlertDescription className="break-words">{notice}</AlertDescription>
              <AlertAction>
                <Button type="button" variant="ghost" size="icon-sm" onClick={dismissNotice} aria-label={t("common.close")}>
                  <X aria-hidden />
                </Button>
              </AlertAction>
            </Alert>
          )}
        </div>
        {refreshFailure && !accessRequired && (
          // Fixed text per failure kind: whether projects are hidden or the last successful read stays, and how to retry.
          <Alert variant={refreshFailureHidesProjects(refreshFailure) ? "destructive" : "warning"} className="mb-5" data-refresh-failure={refreshFailure}>
            <AlertTriangle aria-hidden />
            <AlertTitle>{t(refreshFailureHidesProjects(refreshFailure) ? "dashboard.refresh.hiddenTitle" : "dashboard.refresh.staleTitle")}</AlertTitle>
            <AlertDescription>{t(REFRESH_FAILURE_TEXT[refreshFailure])}</AlertDescription>
          </Alert>
        )}
        {error && (
          <Alert variant="destructive" className="mb-5">
            <AlertTriangle aria-hidden />
            <AlertTitle>{t("dashboard.operationError")}</AlertTitle>
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        {!accessRequired && !loading && section !== "knowledge" && incompleteProjects.length > 0 && (
          <Alert variant="warning" className="mb-5" data-projects-incomplete>
            <AlertTriangle aria-hidden />
            <AlertTitle>{t("dashboard.incomplete.title")}</AlertTitle>
            <AlertDescription>{t("dashboard.incomplete.description", { projects: incompleteProjects.join(", ") })}</AlertDescription>
          </Alert>
        )}

        {accessRequired ? (
          <AccessTokenForm invalid={accessRequired === "invalid"} onSubmit={signIn} />
        ) : loading ? (
          <div className="grid place-items-center py-28 text-muted-foreground">
            <LoaderCircle className="mb-3 size-6 animate-spin motion-reduce:animate-none" aria-hidden />
            {t("dashboard.connecting")}
          </div>
        ) : section === "knowledge" ? (
          // Mounted only for the session on screen, with that session's own credential and coordination handle. A
          // refresh of the session changes no prop; a new session, even with the same token, mounts a new view.
          knowledge && <KnowledgeDashboard key={`knowledge:${sessionGeneration}`} credential={knowledge.credential} coordination={knowledge.coordination} access={knowledge.access} change={knowledgeChange} onSessionLost={knowledge.onSessionLost} />
        ) : data.projects.length === 0 && section !== "resources" ? (
          // An empty registry answer offers registration; a refused or incomplete one is not an empty installation.
          projectsUnavailable || incompleteProjects.length > 0 || !projectCreation ? null : <EmptyState buttonRef={emptyAddTrigger} onAdd={() => openProjectDialog("create", "project", { trigger: emptyAddTrigger.current ?? undefined })} onManage={trigger => openProjectDialog("manage", "project", { trigger })} />
        ) : (
          <section id="projects" className="grid gap-7" aria-label={t("dashboard.projects")}>
            {section === "vault" ? (
              <DevVaultDashboard key={token} snapshot={allProjects ? undefined : selectedSnapshot} aggregate={allProjects} />
            ) : section === "logs" ? (
              <LogsDashboard key={viewKey} snapshots={shown.filter(({ project }) => offered(access.project(project.id, "logs:read"))).map(forLogs)} aggregate={allProjects} session={systemSession} />
            ) : section === "resources" ? (
              <ResourcesDashboard key={viewKey} snapshots={shown} access={access} aggregate={allProjects} view={resourceView} setView={setResourceView}
                diagnostics={mcpDiagnostics} refreshDiagnostics={refreshMcpDiagnostics} session={systemSession} views={registryViews} onDiscover={refreshWorktrees} />
            ) : section === "analysis" ? (
              <TelemetryDashboard key={viewKey} snapshot={allProjects ? undefined : selectedSnapshot} aggregate={allProjects} session={testRunSession} />
            ) : section === "tests" ? (
              <TestsDashboard key={viewKey} snapshots={shown} access={access} aggregate={allProjects} now={observedAt} configurationFor={configurationFor} enqueue={enqueue}
                session={testRunSession} onTestsChanged={refreshTests} onDiscover={refreshWorktrees} onShowForm={setTestForm} setError={setError} />
            ) : allProjects ? (
              <AllProjectsWorktrees snapshots={shown} access={access} controlsFor={controlsFor} onDiscover={refreshWorktrees} setError={setError} onOpenLogs={openFailedLogs} />
            ) : shown.map(snapshot => (
              <ProjectCard key={snapshot.project.id} snapshot={snapshot} access={access} controls={controlsFor(snapshot.project.id, snapshot.project.name)}
                configuration={configurationFor(snapshot.project.id)} onDiscover={() => refreshWorktrees([snapshot.project.id])} setError={setError} system={systemSession} onOpenLogs={openFailedLogs}
                onDetach={projectManagement ? (registrationId, trigger) => openProjectDialog("detach", "project", { registrationId, projectId: registryParents.get(registrationId) ?? null, trigger }) : undefined} />
            ))}
          </section>
        )}
        </div>
        <footer className="flex min-h-14 items-center justify-end border-t border-border px-4 text-xs text-muted-foreground sm:px-7 lg:px-8">
          Worktree Control
        </footer>
      </main>
    </SidebarProvider>
    </LiveChanges>
  );
}

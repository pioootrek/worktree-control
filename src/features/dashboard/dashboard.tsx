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
import { AddProjectDialog } from "@/features/projects/add-project-dialog";
import { ProjectCard } from "@/features/projects/project-card";
import { CapacityDialog } from "@/features/runtime/capacity-dialog";
import { LogsDashboard } from "@/features/logs/logs-dashboard";
import { ResourcesDashboard } from "@/features/storage/resources-dashboard";
import { TestsDashboard } from "@/features/verification/tests-dashboard";
import { TelemetryDashboard } from "@/features/telemetry/telemetry-dashboard";
import { TestQueueDialog } from "@/features/verification/test-queue-dialog";
import { dashboardSummary, type TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { AlertTriangle, CheckCircle2, Gauge, Languages, LoaderCircle, LogOut, Moon, Radio, Settings2, Sun, TestTube2, Users, X } from "lucide-react";
import { type CSSProperties, useEffect, useRef, useState } from "react";
import { ProjectNavigation, projectSections, type ProjectSection } from "./project-navigation";
import { ProjectSwitcher } from "./project-switcher";
import { AllProjectsWorktrees } from "@/features/projects/all-projects-worktrees";
import { ALL_PROJECTS, useProjectSelection } from "./project-selection";
import { KnowledgeDashboard } from "@/features/knowledge/knowledge-dashboard";
import { DevVaultDashboard } from "@/features/dev-vault/dev-vault-dashboard";
import { AccessTokenForm } from "./access-token-form";
import { OPEN_ACCESS, refreshFailureHidesProjects, type RefreshFailure, useDashboard } from "./use-dashboard";

type SystemDialog = "capacity" | "queue" | "mcp" | "backups" | "user-backups" | "accounts";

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
  const { mcpDiagnostics, refreshMcpDiagnostics, data, observedAt, token, accessRequired, signIn, signOut, loading, projectsUnavailable, incompleteProjects, refreshFailure, error, notice, dismissNotice, mutate, setError, runningCount, knowledge, knowledgeChange, userBackupsSession, sessionGeneration } = useDashboard(section === "resources" && resourceView === "sessions");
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
   * The system dialogs and the Add project dialog belong to one session.
   * `sessionGeneration` changes exactly when a session starts, ends or is
   * refused: a sign-out, a refused credential, a change to open mode or a new
   * sign-in, even with the same token. A dialog state recorded for an older
   * generation reads as closed, and each dialog is keyed by the generation, so
   * no draft, path, directory listing or error of the old session stays.
   * Callbacks carry the generation of the render that created them: a late
   * answer of a discarded dialog can neither open nor close a newer session's
   * dialog, and its focus return leaves focus where the next view put it.
   */
  const [addDialog, setAddDialog] = useState({ session: sessionGeneration, open: false });
  const addDialogOpen = addDialog.session === sessionGeneration && addDialog.open;
  const openAddDialog = () => setAddDialog({ session: sessionGeneration, open: true });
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
  const { dark, toggle: toggleTheme } = useTheme();
  const { selectedProjectId, selectProject } = useProjectSelection();
  const allProjects = selectedProjectId === ALL_PROJECTS;
  const selectedSnapshot = data.projects.find(({ project }) => project.id === selectedProjectId) ?? data.projects[0];

  const selectSection = (next: ProjectSection) => {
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
    <SidebarProvider style={{ "--sidebar-width": "13.5rem" } as CSSProperties}>
      <ProjectNavigation section={section} projectName={allProjects ? t("projectSwitcher.all") : selectedSnapshot?.project.name} onSelect={selectSection} />
      <main className="min-w-0 flex-1">
        <header className="sticky top-0 z-30 flex min-h-14 min-w-0 flex-wrap items-center justify-between gap-x-1.5 border-b border-border bg-background/95 px-2 py-1 backdrop-blur-xl sm:gap-x-3 sm:px-5 lg:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-3">
            <SidebarTrigger aria-label={t("dashboard.toggleNavigation")} />
            {section !== "knowledge" && data.projects.length > 0 ? (
              <ProjectSwitcher triggerRef={projectTrigger} projects={data.projects.map(({ project }) => project)} selectedProjectId={allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id ?? null} onSelect={(id) => { selectProject(id); window.scrollTo({ top: 0, behavior: "instant" }); }} onAddProject={openAddDialog} />
            ) : null}
            <h1 className={section !== "knowledge" && data.projects.length > 0 ? "sr-only sm:not-sr-only sm:min-w-0 sm:truncate sm:border-l sm:border-border sm:pl-3 sm:text-lg sm:font-semibold" : "min-w-0 truncate text-base font-semibold sm:text-lg"}>{sectionLabel}</h1>
          </div>
          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <DropdownMenu open={systemOpen} onOpenChange={setSystemOpen}>
              <DropdownMenuTrigger asChild><Button ref={systemTrigger} variant="ghost" size="sm" aria-label={t("layout.system")} className="px-2 sm:px-3"><Gauge aria-hidden /><span className="hidden sm:inline">{t("layout.system")}</span>{(error || refreshFailure || (!loading && !accessRequired && (data.mcp.phase === "stopped" || data.mcp.phase === "unknown"))) && <span className="size-2 rounded-full bg-destructive" aria-hidden />}</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64" onCloseAutoFocus={(event) => { if (systemDialog) event.preventDefault(); }}>
                {!loading && !accessRequired && <DropdownMenuLabel>{dashboardSummary(locale, runningCount, data.projects.length)}</DropdownMenuLabel>}
                <DropdownMenuItem onSelect={() => openSystemDialog("capacity")}><Gauge aria-hidden />{t("capacity.openSettings")}<span className="ml-auto tabular-nums text-muted-foreground">{data.capacity.enabled ? `${data.capacity.used}/${data.capacity.limit}` : data.capacity.used}</span></DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSystemDialog("queue")}><TestTube2 aria-hidden />{t("tests.openSettings")}<span className="ml-auto tabular-nums text-muted-foreground">{data.testQueue.running}/{data.testQueue.limit}{data.testQueue.queued ? ` +${data.testQueue.queued}` : ""}</span></DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSystemDialog("user-backups")}><Gauge aria-hidden />{t("userBackups.title")}</DropdownMenuItem>
                {token.startsWith("wsi_") && <DropdownMenuItem onSelect={() => openSystemDialog("backups")}><Gauge aria-hidden />{t("backups.title")}</DropdownMenuItem>}
                <DropdownMenuItem onSelect={() => openSystemDialog("accounts")}><Users aria-hidden />{t("accountAdmin.title")}</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => openSystemDialog("mcp")}><Radio aria-hidden />{t("mcp.openStatus")}<span className="ml-auto text-muted-foreground">{t(`mcp.phase.${data.mcp.phase}`)}</span></DropdownMenuItem>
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
        <CapacityDialog key={`capacity:${sessionGeneration}`} status={data.capacity} mutate={mutate} setError={setError} open={systemDialog === "capacity"} onOpenChange={changeSystemDialog("capacity")} returnFocus={returnToSystem} />
        <TestQueueDialog key={`queue:${sessionGeneration}`} status={data.testQueue} mutate={mutate} setError={setError} open={systemDialog === "queue"} onOpenChange={changeSystemDialog("queue")} returnFocus={returnToSystem} />
        <McpStatusDialog key={`mcp:${sessionGeneration}`} status={data.mcp} open={systemDialog === "mcp"} onOpenChange={changeSystemDialog("mcp")} returnFocus={returnToSystem} />
        <AddProjectDialog
          key={`add-project:${sessionGeneration}`}
          open={addDialogOpen}
          onOpenChange={next => setAddDialog(current => current.session === sessionGeneration ? { ...current, open: next } : current)}
          mutate={mutate}
          token={token}
          showTrigger={false}
          returnFocus={returnToProject}
        />
        {data.authentication?.mode === "open" && <p className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs font-medium text-destructive sm:px-5">{t("access.openMode", { listen: data.authentication.listen })}</p>}
        {!loading && !accessRequired && (data.mcp.phase === "stopped" || data.mcp.phase === "unknown") && <p className="border-b border-destructive/30 bg-destructive/10 px-4 py-1.5 text-xs font-medium text-destructive sm:px-5">{t("layout.mcpUnavailable", { state: t(`mcp.phase.${data.mcp.phase}`) })}</p>}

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
          projectsUnavailable || incompleteProjects.length > 0 ? null : <EmptyState buttonRef={emptyAddTrigger} onAdd={openAddDialog} />
        ) : (
          <section id="projects" className="grid gap-7" aria-label={t("dashboard.projects")}>
            {section === "vault" ? <DevVaultDashboard key={token} snapshot={allProjects ? undefined : selectedSnapshot} aggregate={allProjects} /> : section === "logs" ? <LogsDashboard key={allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id} snapshots={allProjects ? data.projects : selectedSnapshot ? [selectedSnapshot] : []} aggregate={allProjects} /> : section === "resources" ? <ResourcesDashboard view={resourceView} setView={setResourceView} diagnostics={mcpDiagnostics} refreshDiagnostics={refreshMcpDiagnostics} key={allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id} snapshots={allProjects ? data.projects : selectedSnapshot ? [selectedSnapshot] : []} aggregate={allProjects} mutate={mutate} setError={setError} /> : section === "analysis" ? <TelemetryDashboard key={allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id} snapshot={allProjects ? undefined : selectedSnapshot} aggregate={allProjects} token={token} /> : section === "tests" ? <TestsDashboard now={observedAt} key={allProjects ? ALL_PROJECTS : selectedSnapshot?.project.id} snapshots={allProjects ? data.projects : selectedSnapshot ? [selectedSnapshot] : []} aggregate={allProjects} mutate={mutate} setError={setError} /> : allProjects && section === "worktrees" ? <AllProjectsWorktrees snapshots={data.projects} mutate={mutate} setError={setError} onOpenLogs={openFailedLogs} /> : (allProjects ? data.projects : selectedSnapshot ? [selectedSnapshot] : []).map((snapshot) => <ProjectCard key={snapshot.project.id} snapshot={snapshot} section={section} mutate={mutate} setError={setError} token={token} onOpenLogs={openFailedLogs} />)}
          </section>
        )}
        </div>
        <footer className="flex min-h-14 items-center justify-end border-t border-border px-4 text-xs text-muted-foreground sm:px-7 lg:px-8">
          Worktree Control
        </footer>
      </main>
    </SidebarProvider>
  );
}

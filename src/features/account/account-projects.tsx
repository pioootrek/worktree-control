"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, LoaderCircle, LockKeyhole, RefreshCw, Settings2, Unlink } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import type { TranslationKey } from "@/i18n/messages";
import {
  describeSession, listAllProjects, ProjectReadError, projectStatus, projectWorktrees,
  type DiscoveredWorktree, type ProjectId, type ProjectListItem, type ProjectStatusDetail, type ProjectWorktreesResult,
  type ProjectReadCredential, type RegistrationStatus, type RegistrationSummary, type RegistrationWorktrees,
} from "@/features/projects/project-reads-client";
import { concerns, EVERYTHING_CHANGED, useLiveChange } from "@/features/events/live-changes";
import { FailureAlert } from "@/features/runtime/failure-alert";
import { ProjectManagementDialog } from "@/features/projects/project-management-dialog";
import { registrationViews, type RegistrationView } from "@/features/projects/registry-claims";
import { useClaimRenewal } from "@/features/projects/use-claim-renewal";
import { useRegistrationActions, type RegistrationControls } from "@/features/projects/use-registration-actions";
import { AccountRegistrationControls } from "@/features/account/account-registration-controls";
import { AccountRegistrationConfiguration } from "@/features/account/account-registration-configuration";
import { AccountRegistrationValues } from "@/features/account/account-registration-values";
import { AccountRegistrationTests } from "@/features/account/account-registration-tests";
import { AccountRegistrationSystem } from "@/features/account/account-registration-system";
import type { ProjectPermission } from "@/shared/contracts/operations";
import type { TabCoordination } from "@/features/coordination/tab-coordination";

/**
 * The account-mode Projects tab: a view of the shared project reads
 * (`project.list`, `project.status`, `project.worktrees`) on the session
 * cookie. Nothing here grants or infers an action: the reads carry no
 * actions. Claims and managed-server control (D3-4/D3-5) are the shared
 * `claim.*` and `runtime.*` operations, sent by `AccountRegistrationControls`
 * on the same cookie and the tab's coordination session. They are offered only
 * where `session.describe` lists the permission for this project (read only
 * when the account asks to see the controls, and again on a manual refresh
 * while they are shown), each stop, restart, switch and
 * forced release asks first, and the controller decides every request again.
 * Configuration (D3-6) is the shared `config.read`, `profile.*`, `config.tls_set`,
 * `test_preset.*` and `preset.timeout_set` operations, sent by
 * `AccountRegistrationConfiguration` on the same cookie and coordination
 * session. It shows with the controls, reads a registration's structure only
 * when the account opens it, discovers presets only on their own request, and
 * reads literal values only inside the environment dialog on request. Nothing
 * there restarts the server. Test runs (D3-7) are the shared `test_run.*`
 * operations, sent by `AccountRegistrationTests` on the same cookie and
 * coordination session, which originates the runs it enqueues and alone may
 * cancel them. They show with the controls, read the recent runs only when the
 * account opens them, and read a run's status and its output separately, in
 * its detail, on request. Storage, runtime logs and Godot Web (D3-8a) are
 * sections of `AccountRegistrationSystem`, read only once opened.
 * An account that holds `secrets:*` without `project:read` sees no project in
 * `project.list`; `AccountRegistrationValues`, below the list whatever it
 * shows, reaches the values of a registration it names by ID without reading
 * that registration's project, status or structure.
 * Renewal is explicit: nothing here renews a claim because the page is visible.
 *
 * Project and registration writes belong to the shared project management
 * dialog. "Manage projects" opens it on the selected project, or to create one
 * when none is listed, and each registration opens it to detach that
 * registration. The view never decides whether the account may write: the
 * dialog reads the session's permissions when it opens and offers only the
 * writes they allow. It is mounted only once opened, so the tab makes no
 * request for it before then. After a change the dialog reports, the list and
 * the selected project's status are read again, through the same single
 * read of each kind.
 *
 * The event stream says when to read again: the list after a change of the
 * registry, the status after a change of one of its registrations. A poll is
 * the fallback and finds what no event tells, such as a lost grant: the list
 * every 60 s and the status every 30 s, only while the page is visible. There
 * is never a second read of the same kind while one is in flight (a request
 * made meanwhile runs once after it). Worktrees are discovered only when
 * asked, one discovery at a time.
 *
 * A 401 on any read ends the session. A 403 or 404 on the selected project
 * clears what was shown for it and refreshes the list once; the next status
 * poll is the only retry, so a lasting refusal never loops. A read asked
 * before that loss shows nothing when it answers, whatever it says; only its
 * 401 still ends the session. Every read belongs to the mounted view: leaving
 * a project, the tab or the session aborts it, so no answer can land in a
 * later view or session. Nothing is stored.
 *
 * The list, status and worktree reads present the tab's coordination session
 * of the signed-in generation; the client replaces a stale one itself.
 *
 * Discovered worktrees belong to the registrations the status showed when
 * they were found. A status that shows other registrations drops them for
 * good, even if a later status shows the first ones again, and so does a
 * discovery that was running while it arrived: only a new request shows
 * worktrees again.
 */

const LIST_POLL_MS = 60_000;
const STATUS_POLL_MS = 30_000;
/** How often open controls read the account's permissions again: no event reports a changed role. */
const PERMISSIONS_POLL_MS = 60_000;

/** What a failed read means to this view. */
type Failure = "session" | "access" | "changed" | "busy" | "rateLimited" | "unavailable" | "failed";
type Outcome<T> = { ok: true; value: T } | { ok: false; failure: Failure };
type VisibleProject = ProjectListItem & { projectId: ProjectId };

function failureOf(error: unknown): Failure {
  if (!(error instanceof ProjectReadError)) return "failed";
  if (error.status === 401) return "session";
  if (error.status === 403 || error.status === 404) return "access";
  if (error.reason === "resource_changed") return "changed";
  if (error.category === "busy") return "busy";
  if (error.category === "rate_limited") return "rateLimited";
  if (error.category === "unavailable" || error.status >= 500) return "unavailable";
  return "failed";
}

/** The reason a failure adds to what failed; a plain failure adds none. */
const FAILURE_REASONS: Record<Exclude<Failure, "failed">, TranslationKey> = {
  session: "account.sessionLost",
  access: "account.denied",
  changed: "accountProjects.changed",
  busy: "accountProjects.busy",
  rateLimited: "account.rateLimited",
  unavailable: "account.unavailable",
};

/** What failed, then why when that is known. */
function describeFailure(t: (key: TranslationKey) => string, what: TranslationKey, failure: Failure): string {
  return failure === "failed" ? t(what) : `${t(what)} ${t(FAILURE_REASONS[failure])}`;
}

/**
 * Reads owned by one mounted view. Unmounting aborts every read in flight and
 * resolves it as null, as is an answer that arrives after the abort.
 */
function useOwnedReads() {
  const owned = useRef<Set<AbortController> | null>(null);
  useEffect(() => {
    const live = new Set<AbortController>();
    owned.current = live;
    return () => {
      owned.current = null;
      for (const controller of live) controller.abort();
    };
  }, []);
  return useCallback(async <T,>(read: (signal: AbortSignal) => Promise<T>): Promise<Outcome<T> | null> => {
    const live = owned.current;
    if (!live) return null;
    const controller = new AbortController();
    live.add(controller);
    try {
      const value = await read(controller.signal);
      return controller.signal.aborted ? null : { ok: true, value };
    } catch (error) {
      return controller.signal.aborted ? null : { ok: false, failure: failureOf(error) };
    } finally {
      live.delete(controller);
    }
  }, []);
}

/**
 * One read of a kind at a time. A request made while one runs is kept as a
 * single follow-up, so a refresh after a change is never lost and never
 * doubles a read already in flight.
 */
function useCoalesced(run: () => Promise<void>) {
  const state = useRef({ running: false, again: false });
  return useCallback(async () => {
    const current = state.current;
    if (current.running) { current.again = true; return; }
    current.running = true;
    try {
      do {
        current.again = false;
        await run();
      } while (current.again);
    } finally {
      current.running = false;
    }
  }, [run]);
}

interface ListView {
  projects: VisibleProject[] | null;
  selection: ProjectId | null;
  /** Name of a selected project a refresh no longer listed. */
  removed: string | null;
}

type ManagementAction = "create" | "manage" | "detach";

/** One opening of the management dialog; its target is fixed when it opens, so a later poll never moves it. */
interface Management {
  /** Increments with every opening: each one mounts a fresh dialog. */
  opening: number;
  open: boolean;
  action: ManagementAction;
  projectId?: string;
  registrationId?: string;
}

export function AccountProjects({ credential, coordination, onSessionLost }: {
  /** The account session's cookie credential; the reads and the management dialog present it. */
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t } = useI18n();
  const read = useOwnedReads();
  const [view, setView] = useState<ListView>({ projects: null, selection: null, removed: null });
  const [listFailure, setListFailure] = useState<Failure | null>(null);
  const [refreshes, setRefreshes] = useState(0);
  const [management, setManagement] = useState<Management | null>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  /** The control that opened the dialog; focus returns to it while it remains, otherwise to "Manage projects". */
  const opener = useRef<HTMLElement | null>(null);

  const readList = useCallback(async () => {
    const outcome = await read(signal => listAllProjects(credential, signal, coordination));
    if (!outcome) return;
    if (!outcome.ok) {
      if (outcome.failure === "session") onSessionLost();
      else setListFailure(outcome.failure);
      return;
    }
    // A session never receives a parentless registration; the client refuses one.
    const projects = outcome.value.filter((item): item is VisibleProject => item.projectId !== null);
    setListFailure(null);
    setView(current => {
      const selected = current.projects?.find(project => project.projectId === current.selection) ?? null;
      const kept = selected !== null && projects.some(project => project.projectId === selected.projectId);
      return {
        projects,
        selection: kept ? selected.projectId : projects[0]?.projectId ?? null,
        removed: selected !== null && !kept ? selected.name : current.removed,
      };
    });
  }, [coordination, credential, onSessionLost, read]);
  const loadList = useCoalesced(readList);
  const refreshVisibility = useCallback(() => { void loadList(); }, [loadList]);

  useEffect(() => {
    void loadList();
    const timer = window.setInterval(() => { if (!document.hidden) void loadList(); }, LIST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadList]);
  useLiveChange(change => { if (concerns(change, ["topology", "metadata"])) void loadList(); });

  const refresh = () => {
    void loadList();
    setRefreshes(count => count + 1);
  };
  const select = (projectId: string) => {
    setView(current => {
      const next = current.projects?.find(project => project.projectId === projectId);
      return next ? { ...current, selection: next.projectId, removed: null } : current;
    });
  };
  const openManagement = (from: HTMLElement, target: Omit<Management, "opening" | "open">) => {
    opener.current = from;
    setManagement(current => ({ ...target, opening: (current?.opening ?? 0) + 1, open: true }));
  };
  const managementOpenChange = (open: boolean) => setManagement(current => (current ? { ...current, open } : current));
  const returnFocus = () => {
    // A detached registration takes its control with it.
    const target = opener.current?.isConnected ? opener.current : manageButton.current;
    target?.focus();
  };
  const detach = (from: HTMLElement, projectId: ProjectId, registrationId: string) => openManagement(from, { action: "detach", projectId, registrationId });

  const { projects, removed } = view;
  if (projects === null) {
    if (listFailure) {
      return (
        <div className="grid gap-3">
          <Alert variant="destructive"><AlertTriangle aria-hidden /><AlertDescription>{describeFailure(t, "accountProjects.listFailed", listFailure)}</AlertDescription></Alert>
          <Button variant="outline" className="w-fit" onClick={refresh}><RefreshCw aria-hidden className="size-4" />{t("account.retry")}</Button>
        </div>
      );
    }
    return (
      <p role="status" className="py-16 text-muted-foreground">
        <LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("accountProjects.loading")}
      </p>
    );
  }

  const selected = projects.find(project => project.projectId === view.selection) ?? projects[0] ?? null;
  return (
    <div className="grid min-w-0 gap-5" data-account-projects>
      <div className="flex flex-wrap items-end gap-3">
        {selected && (
          <div className="w-full min-w-0 space-y-1.5 sm:w-80">
            <Label htmlFor="account-project">{t("account.projects")}</Label>
            <select id="account-project" className="h-9 w-full min-w-0 rounded-md border border-input bg-transparent px-3 text-sm"
              value={selected.projectId} onChange={event => select(event.target.value)}>
              {projects.map(project => (
                <option key={project.projectId} value={project.projectId}>
                  {project.status === "archived" ? t("accountProjects.archivedOption", { name: project.name }) : project.name}
                </option>
              ))}
            </select>
          </div>
        )}
        <Button variant="outline" className="h-9" onClick={refresh}><RefreshCw aria-hidden className="size-4" />{t("accountProjects.refresh")}</Button>
        <Button ref={manageButton} className="h-9" data-manage-projects aria-haspopup="dialog"
          onClick={event => openManagement(event.currentTarget, selected ? { action: "manage", projectId: selected.projectId } : { action: "create" })}>
          <Settings2 aria-hidden className="size-4" />{t("project.manage")}
        </Button>
      </div>
      {removed && <p role="status" className="text-sm" data-project-removed>{t("accountProjects.removed", { name: removed })}</p>}
      {listFailure && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription>{describeFailure(t, "accountProjects.listFailed", listFailure)} {t("accountProjects.stale")}</AlertDescription>
        </Alert>
      )}
      <p className="text-sm text-muted-foreground">{t("accountProjects.readOnly")}</p>
      {selected
        ? <ProjectDetail key={selected.projectId} project={selected} credential={credential} coordination={coordination} refreshes={refreshes}
            onAccessLost={refreshVisibility} onSessionLost={onSessionLost} onDetach={detach} />
        : <p className="py-10 text-muted-foreground">{t("account.noProjects")}</p>}
      <AccountRegistrationValues credential={credential} coordination={coordination} onSessionLost={onSessionLost} />
      {management && (
        <ProjectManagementDialog
          key={management.opening}
          open={management.open}
          onOpenChange={managementOpenChange}
          credential={credential}
          coordination={coordination}
          onSessionLost={onSessionLost}
          // The list and the selected project's status are read again, each through its single coalesced read.
          onChanged={refresh}
          returnFocus={returnFocus}
          initialAction={management.action}
          initialProjectId={management.projectId}
          initialRegistrationId={management.registrationId}
        />
      )}
    </div>
  );
}

interface Discovery {
  result: ProjectWorktreesResult | null;
  failure: Failure | null;
  loading: boolean;
}
const NO_DISCOVERY: Discovery = { result: null, failure: null, loading: false };

/** The registrations an answer describes, in order. */
function registrationsOf(answer: ProjectStatusDetail | ProjectWorktreesResult): string[] {
  return answer.registrations.map(entry => entry.registrationId);
}

const sameRegistrations = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

/**
 * Whether a discovery describes the registrations the status shows. The status
 * reads every registration; a discovery covers at most the first 16, so a
 * truncated one must be exactly the first of them, with more remaining.
 */
function discoveryMatches(shown: readonly string[] | null, found: ProjectWorktreesResult): boolean {
  if (shown === null) return false;
  const ids = registrationsOf(found);
  if (found.registrationsTruncated ? ids.length >= shown.length : ids.length !== shown.length) return false;
  return ids.every((id, index) => id === shown[index]);
}

function ProjectDetail({ project, credential, coordination, refreshes, onAccessLost, onSessionLost, onDetach }: {
  project: VisibleProject;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  /** Incremented by the panel's manual refresh. */
  refreshes: number;
  /** The project became unreadable: the panel refreshes its list once. */
  onAccessLost: () => void;
  onSessionLost: () => void;
  /** Opens the management dialog to detach one registration of this project. */
  onDetach: (from: HTMLElement, projectId: ProjectId, registrationId: string) => void;
}) {
  const { t } = useI18n();
  const read = useOwnedReads();
  const headingId = useId();
  const projectId = project.projectId;
  const [status, setStatus] = useState<ProjectStatusDetail | null>(null);
  const [statusFailure, setStatusFailure] = useState<Failure | null>(null);
  const [accessLost, setAccessLost] = useState(false);
  const [discovery, setDiscovery] = useState<Discovery>(NO_DISCOVERY);
  const discovering = useRef(false);
  /** Advanced by every access loss: a read that started before one never shows its answer. */
  const accessEpoch = useRef(0);
  /** The registrations of the last status shown, kept across an access loss. */
  const shownRegistrations = useRef<readonly string[] | null>(null);
  /** Advanced whenever a status shows other registrations than the one before it (a remap or move). */
  const registrationEpoch = useRef(0);

  /** Clears everything shown for the project and lets the panel re-read what the account may see. */
  const loseAccess = useCallback(() => {
    accessEpoch.current += 1;
    setStatus(null);
    setStatusFailure(null);
    // Hide the result immediately. A scan already in flight still owns the
    // single discovery slot if access returns before that scan settles.
    setDiscovery({ ...NO_DISCOVERY, loading: discovering.current });
    setAccessLost(true);
    onAccessLost();
  }, [onAccessLost]);

  const readStatus = useCallback(async () => {
    const epoch = accessEpoch.current;
    const outcome = await read(signal => projectStatus(credential, projectId, signal, coordination));
    if (!outcome) return;
    if (epoch !== accessEpoch.current) {
      // Asked before access was lost: its answer, success or failure, predates the loss and shows nothing.
      // Only a session loss still matters; a poll asked after the loss shows the project again.
      if (!outcome.ok && outcome.failure === "session") onSessionLost();
      return;
    }
    if (!outcome.ok) {
      if (outcome.failure === "session") onSessionLost();
      else if (outcome.failure === "access") loseAccess();
      else setStatusFailure(outcome.failure);
      return;
    }
    const registrations = registrationsOf(outcome.value);
    if (shownRegistrations.current !== null && !sameRegistrations(registrations, shownRegistrations.current)) {
      registrationEpoch.current += 1;
      // The worktrees shown were found for registrations that no longer stand: they never show again.
      setDiscovery(current => (current.result ? { ...current, result: null, failure: "changed" } : current));
    }
    shownRegistrations.current = registrations;
    setStatus(outcome.value);
    setStatusFailure(null);
    setAccessLost(false);
  }, [coordination, credential, loseAccess, onSessionLost, projectId, read]);
  const loadStatus = useCoalesced(readStatus);

  useEffect(() => {
    void loadStatus();
    const timer = window.setInterval(() => { if (!document.hidden) void loadStatus(); }, STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [loadStatus]);
  // A registration moved here is not shown yet, so a change of the registry always counts.
  useLiveChange(change => {
    if (concerns(change, ["topology"]) || (shownRegistrations.current ?? []).some(id => concerns(change, ["runtime", "reservation", "metadata"], id))) void loadStatus();
  });
  // A manual refresh made after this view mounted; the mount's own read covers earlier ones.
  const handledRefreshes = useRef(refreshes);
  useEffect(() => {
    if (refreshes === handledRefreshes.current) return;
    handledRefreshes.current = refreshes;
    void loadStatus();
  }, [loadStatus, refreshes]);

  const loadWorktrees = async () => {
    if (discovering.current) return;
    discovering.current = true;
    const epoch = accessEpoch.current;
    const registrations = registrationEpoch.current;
    setDiscovery(current => ({ ...current, failure: null, loading: true }));
    const outcome = await read(signal => projectWorktrees(credential, projectId, signal, coordination));
    discovering.current = false;
    if (!outcome) return;
    if (epoch !== accessEpoch.current) {
      // Free the slot without displaying the pre-loss answer.
      setDiscovery(NO_DISCOVERY);
      if (!outcome.ok && outcome.failure === "session") onSessionLost();
      return;
    }
    if (!outcome.ok) {
      if (outcome.failure === "session") { onSessionLost(); return; }
      if (outcome.failure === "access") { loseAccess(); return; }
      setDiscovery({ result: null, failure: outcome.failure, loading: false });
      // The registrations moved during discovery: show their current state.
      if (outcome.failure === "changed") void loadStatus();
      return;
    }
    // A remap was shown while discovery ran, or the answer describes other registrations than the status shows
    // (all of them, or the first 16 when it is truncated): its worktrees may belong to registrations that no longer
    // stand, so it is never shown.
    const mismatched = !discoveryMatches(shownRegistrations.current, outcome.value);
    if (mismatched || registrations !== registrationEpoch.current) {
      setDiscovery({ result: null, failure: "changed", loading: false });
      // The discovery saw registrations the status does not show yet: read their current state, as after a conflict.
      if (mismatched) void loadStatus();
      return;
    }
    setDiscovery({ result: outcome.value, failure: null, loading: false });
  };

  // What `session.describe` says the account holds on this project: a hint that decides which controls show.
  const [permissions, setPermissions] = useState<ReadonlySet<ProjectPermission> | null>(null);
  const [controlsShown, setControlsShown] = useState(false);
  const [permissionsFailed, setPermissionsFailed] = useState(false);
  const readPermissions = useCallback(async () => {
    const outcome = await read(signal => describeSession(credential, signal));
    if (!outcome) return;
    if (!outcome.ok) {
      if (outcome.failure === "session") onSessionLost();
      else setPermissionsFailed(true);
      return;
    }
    setPermissionsFailed(false);
    const description = outcome.value;
    const entry = description.projects.find(item => item.projectId === projectId);
    // A project the truncated description does not list gets no controls; it is never guessed.
    setPermissions(description.fullAuthority
      ? new Set<ProjectPermission>([
        "claims:manage", "runtime:control", "runtime:administer",
        "config:read", "config:write", "secrets:read", "secrets:write", "profiles:select", "tests:read", "tests:run",
        "project:read", "storage:read", "storage:manage", "logs:read",
      ])
      : new Set(entry?.permissions ?? []));
  }, [credential, onSessionLost, projectId, read]);
  const loadPermissions = useCoalesced(readPermissions);
  useEffect(() => { if (controlsShown) void loadPermissions(); }, [controlsShown, loadPermissions, refreshes]);
  // Controls of a permission taken away meanwhile, and the values they show, go without a reload.
  useEffect(() => {
    if (!controlsShown) return;
    const timer = window.setInterval(() => { if (!document.hidden) void loadPermissions(); }, PERMISSIONS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [controlsShown, loadPermissions]);
  useLiveChange(change => { if (controlsShown && change === EVERYTHING_CHANGED) void loadPermissions(); });

  const views = useMemo(() => registrationViews(
    [{ projectId, name: project.name, status: status?.status ?? project.status, registrations: status?.registrations ?? [], registrationsTruncated: false }],
    new Map((status?.registrations ?? []).map(entry => [entry.registrationId, entry])),
  ), [project.name, project.status, projectId, status]);
  const [notice, setNotice] = useState<string | null>(null);
  const { controlsFor, renewOwn } = useRegistrationActions({
    credential, tab: coordination, views, notify: setNotice, onChanged: () => { void loadStatus(); }, onSessionLost,
  });
  // Own claims are renewed while the user works in this project's view: an archived project's never, and not once
  // the account is known to lack `claims:manage`. A refusal ends the renewal of that claim.
  const mayRenew = useCallback((view: RegistrationView) => !view.archived && (permissions === null || permissions.has("claims:manage")), [permissions]);
  useClaimRenewal({ views, enabled: true, allowed: mayRenew, renew: renewOwn });

  const name = status?.name ?? project.name;
  const archived = (status?.status ?? project.status) === "archived";
  const worktrees = discovery.result;
  const worktreesFailure = discovery.failure;

  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-4 rounded-xl border border-border bg-card/30 p-4 sm:p-5" data-project-detail={projectId}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id={headingId} className="min-w-0 break-words text-lg font-semibold">{name}</h2>
        {archived && <Badge variant="outline" data-project-archived>{t("accountProjects.archived")}</Badge>}
      </div>
      {accessLost && (
        <Alert variant="destructive" data-project-access-lost>
          <AlertTriangle aria-hidden /><AlertDescription>{t("accountProjects.accessLost")}</AlertDescription>
        </Alert>
      )}
      {statusFailure && (
        <Alert variant="destructive">
          <AlertTriangle aria-hidden />
          <AlertDescription>{describeFailure(t, "accountProjects.statusFailed", statusFailure)}{status ? ` ${t("accountProjects.stale")}` : ""}</AlertDescription>
        </Alert>
      )}
      {!status && !accessLost && !statusFailure && (
        <p role="status" className="text-sm text-muted-foreground">
          <LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("accountProjects.statusLoading")}
        </p>
      )}
      {status && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button variant="outline" onClick={() => void loadWorktrees()} disabled={discovery.loading} aria-busy={discovery.loading}>
              {discovery.loading ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}
              {t("accountProjects.loadWorktrees")}
            </Button>
            <p className="min-w-0 text-xs text-muted-foreground">{t("accountProjects.worktreesHint")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Button variant="outline" aria-expanded={controlsShown} data-account-controls-toggle onClick={() => setControlsShown(shown => !shown)}>
              <LockKeyhole aria-hidden className="size-4" />{t(controlsShown ? "accountControls.hide" : "accountControls.show")}
            </Button>
            <p className="min-w-0 text-xs text-muted-foreground">{t(archived ? "accountControls.hintArchived" : "accountControls.hint")}</p>
          </div>
          {controlsShown && permissions === null && !permissionsFailed && (
            <p role="status" className="text-sm text-muted-foreground">
              <LoaderCircle className="mr-2 inline size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("accountControls.loading")}
            </p>
          )}
          {controlsShown && permissionsFailed && (
            <Alert variant="destructive" data-account-controls-failed>
              <AlertTriangle aria-hidden /><AlertDescription>{t("accountControls.failed")}</AlertDescription>
            </Alert>
          )}
          {discovery.loading && <p role="status" className="text-sm text-muted-foreground">{t("accountProjects.worktreesLoading")}</p>}
          {worktreesFailure && (
            <Alert variant={worktreesFailure === "changed" || worktreesFailure === "busy" ? "warning" : "destructive"} data-worktrees-failure={worktreesFailure}>
              <AlertTriangle aria-hidden />
              <AlertDescription>{worktreesFailure === "changed" ? t("accountProjects.worktreesChanged") : describeFailure(t, "accountProjects.worktreesFailed", worktreesFailure)}</AlertDescription>
            </Alert>
          )}
          {status.registrations.length === 0
            ? <p className="text-sm text-muted-foreground" data-project-no-registrations>{t("accountProjects.noRegistrations")}</p>
            : (
              <ul className="grid min-w-0 gap-3" aria-label={t("accountProjects.registrations")}>
                {status.registrations.map(registration => (
                  <RegistrationItem key={registration.registrationId} registration={registration}
                    controls={controlsFor(registration.registrationId, registration.name)}
                    permissions={controlsShown ? permissions : null}
                    worktrees={worktrees?.registrations.find(entry => entry.registrationId === registration.registrationId) ?? null}
                    credential={credential} coordination={coordination} onSessionLost={onSessionLost}
                    onDetach={from => onDetach(from, projectId, registration.registrationId)} />
                ))}
              </ul>
            )}
          {notice && <p role="status" className="text-sm" data-registration-notice>{notice}</p>}
          {/* The status lists every registration; a discovery covers only the first 16, as the notice says. */}
          {worktrees?.registrationsTruncated && (
            <p className="text-sm text-muted-foreground" data-worktree-registrations-truncated>
              {t("accountProjects.worktreeRegistrationsTruncated", { count: worktrees.registrations.length })}
            </p>
          )}
        </>
      )}
    </section>
  );
}

function RegistrationItem({ registration, controls, permissions, worktrees, credential, coordination, onSessionLost, onDetach }: {
  registration: RegistrationStatus | RegistrationSummary;
  controls: RegistrationControls;
  /** The account's permissions on the project, or null when they are unknown or not asked for. */
  permissions: ReadonlySet<ProjectPermission> | null;
  worktrees: RegistrationWorktrees | null;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  onDetach: (from: HTMLElement) => void;
}) {
  const { t, locale } = useI18n();
  const nameId = useId();
  // The client asks for detail entries; a summary entry would simply show fewer fields.
  const detail = "selectedWorktreePath" in registration ? registration : null;
  const holder = detail?.claimHolder;
  const claim = t(`accountProjects.claim.${registration.claim}`)
    + (holder ? ` · ${t(`accountProjects.holder.${holder.kind}`)}${holder.accountId ? ` ${holder.accountId}` : ""}` : "");
  const selectedPath = detail?.selectedWorktreePath ?? null;
  const field = (label: string, value: string, mono = false) => (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={`min-w-0 break-all text-sm ${mono ? "font-mono" : ""}`}>{value}</dd>
    </div>
  );
  return (
    <li className="grid min-w-0 gap-3 rounded-lg border border-border p-3" data-project-registration={registration.registrationId}>
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <h3 id={nameId} className="min-w-0 break-all font-medium">{registration.name}</h3>
        {/* The dialog decides whether this account may detach it; the name tells which registration the control acts on. */}
        <Button variant="outline" size="sm" aria-haspopup="dialog" aria-describedby={nameId} data-detach-registration={registration.registrationId}
          onClick={event => onDetach(event.currentTarget)}>
          <Unlink aria-hidden className="size-4" />{t("project.detach")}
        </Button>
      </div>
      <dl className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-2">
        {field(t("accountProjects.phase"), t(`phase.${registration.phase}`))}
        {field(t("accountProjects.port"), String(registration.port))}
        {field(t("accountProjects.worktree"), registration.worktreePath ?? t("accountProjects.noWorktree"), registration.worktreePath !== null)}
        {selectedPath !== null && selectedPath !== registration.worktreePath && field(t("accountProjects.selectedWorktree"), selectedPath, true)}
        {field(t("accountProjects.claim"), claim)}
        {detail?.startedAt && field(t("accountProjects.startedAt"), new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(new Date(detail.startedAt)))}
      </dl>
      {detail?.failure && <FailureAlert port={registration.port} executable={null} failure={detail.failure} />}
      {worktrees && <WorktreeList name={registration.name} entry={worktrees} />}
      <AccountRegistrationControls registration={registration} controls={controls} permissions={permissions} worktrees={worktrees} nameId={nameId} />
      {/* Unmounted with the controls: hiding them drops everything the section read. */}
      <AccountRegistrationConfiguration registration={registration} permissions={permissions} mappingVersion={controls.view.mappingVersion}
        credential={credential} coordination={coordination} onSessionLost={onSessionLost} nameId={nameId} />
      <AccountRegistrationTests registration={registration} permissions={permissions} controls={controls}
        credential={credential} coordination={coordination} onSessionLost={onSessionLost} nameId={nameId} />
      <AccountRegistrationSystem registration={registration} permissions={permissions} view={controls.view} worktrees={worktrees}
        credential={credential} coordination={coordination} onSessionLost={onSessionLost} nameId={nameId} />
    </li>
  );
}

function WorktreeList({ name, entry }: { name: string; entry: RegistrationWorktrees }) {
  const { t } = useI18n();
  if (entry.discovery === "unavailable") {
    return <p className="text-sm text-destructive" data-discovery="unavailable">{t("accountProjects.discoveryUnavailable")}</p>;
  }
  return (
    <div className="grid min-w-0 gap-2" data-discovery={entry.discovery}>
      {entry.discovery === "partial" && <p className="text-sm text-muted-foreground">{t("accountProjects.discoveryPartial")}</p>}
      {entry.worktrees.length === 0
        // The project's budget of 64 worktrees can end before this registration: then it has more than none.
        ? !entry.worktreesTruncated && <p className="text-sm text-muted-foreground">{t("accountProjects.noWorktrees")}</p>
        : (
          <ul className="grid min-w-0 gap-2" aria-label={t("accountProjects.worktreesOf", { name })}>
            {entry.worktrees.map(tree => <WorktreeItem key={tree.path} tree={tree} />)}
          </ul>
        )}
      {entry.worktreesTruncated && <p className="text-sm text-muted-foreground" data-worktrees-truncated>{t("accountProjects.worktreesTruncated")}</p>}
    </div>
  );
}

function WorktreeItem({ tree }: { tree: DiscoveredWorktree }) {
  const { t } = useI18n();
  const dirty = tree.dirty === null ? "unknown" : tree.dirty ? "dirty" : "clean";
  return (
    <li className="grid min-w-0 gap-1 rounded-md bg-muted/40 px-3 py-2 text-sm" data-project-worktree={tree.path}>
      <span className="min-w-0 break-all font-mono">{tree.path}</span>
      <span className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="break-all">{tree.branch ?? t("accountProjects.detached", { head: tree.shortHead })}</span>
        <span className="font-mono">{tree.shortHead}</span>
        <span data-worktree-dirty={dirty}>{t(`accountProjects.dirty.${dirty}`)}</span>
        {tree.locked && <span>{t("accountProjects.locked")}</span>}
        {tree.prunable && <span>{t("accountProjects.prunable")}</span>}
      </span>
    </li>
  );
}

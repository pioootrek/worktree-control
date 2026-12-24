"use client";

import { AlertTriangle, Gamepad2, HardDrive, LoaderCircle, RefreshCw, ScrollText } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { useChangeRevision } from "@/features/events/live-changes";
import { LogConsole, useRuntimeLogs } from "@/features/logs/logs-dashboard";
import type { ProjectReadCredential, RegistrationStatus, RegistrationSummary, RegistrationWorktrees } from "@/features/projects/project-reads-client";
import type { RegistrationView } from "@/features/projects/registry-claims";
import { GodotWebSettingsDialog } from "@/features/runtime/godot-web-settings-dialog";
import { WebExportPanel } from "@/features/runtime/web-export-panel";
import { WorktreeStoragePanel } from "@/features/storage/worktree-storage-panel";
import { registrationTarget } from "@/features/system/system-model";
import { SystemFailure, useSystemSession, type SystemSession } from "@/features/system/system-session";
import { useSystemRead } from "@/features/system/use-system-read";
import { useI18n } from "@/i18n/provider";
import type { ProjectPermission } from "@/shared/contracts/operations";
import type { GodotWebConfig } from "@/shared/contracts/godot-web";

type Section = "storage" | "logs" | "godot";
type Registration = RegistrationStatus | RegistrationSummary;
/** Open logs without the event stream are as old as the status beside them at most. */
const LOGS_POLL_MS = 30_000;

/**
 * Storage, runtime logs and Godot Web of one registration on the account Projects tab (D3-8a), on the account's cookie
 * and the tab's coordination session, through the same operations and panels as the installation dashboard.
 *
 * Nothing is read before the account opens a section, and closing it drops what it read. Storage reads the stored
 * measurement of the chosen worktree; a scan runs only when the account asks for one. An open section reads again when
 * the event stream names what it shows; a pending scan and a running export also at a bounded interval that stops.
 * `permissions` is the hint from `session.describe`: a section or action it excludes is neither offered nor requested,
 * and the controller decides every request.
 *
 * The session of the writes stays while the registration is shown, so a write whose outcome is unknown keeps its
 * idempotency key when its section is closed and opened again.
 */
export function AccountRegistrationSystem({ registration, permissions, view, worktrees, credential, coordination, onSessionLost, nameId }: {
  registration: Registration;
  permissions: ReadonlySet<ProjectPermission> | null;
  view: RegistrationView;
  worktrees: RegistrationWorktrees | null;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  nameId: string;
}) {
  const { t } = useI18n();
  const baseId = useId();
  const [open, setOpen] = useState<ReadonlySet<Section>>(new Set());
  const [notice, setNotice] = useState<string | null>(null);
  const [changes, setChanges] = useState({ storage: 0, godot: 0 });
  const system = useSystemSession({
    credential, tab: coordination, notify: setNotice, onSessionLost,
    onChanged: operation => setChanges(current => (operation.startsWith("storage.")
      ? { ...current, storage: current.storage + 1 } : { ...current, godot: current.godot + 1 })),
  });
  // A new attempt drops the notice of an earlier one, so a refusal never stands beside a success.
  const session = useMemo<SystemSession | null>(() => system && {
    ...system, write: (operation, input, success) => { setNotice(null); return system.write(operation, input, success); },
  }, [system]);
  if (permissions === null) return null;
  const offered: Section[] = [
    ...(permissions.has("storage:read") || permissions.has("storage:manage") ? ["storage" as const] : []),
    ...(permissions.has("logs:read") ? ["logs" as const] : []),
    ...(permissions.has("project:read") ? ["godot" as const] : []),
  ];
  if (offered.length === 0) return null;
  const toggle = (section: Section) => setOpen(current => {
    const next = new Set(current);
    if (!next.delete(section)) next.add(section);
    return next;
  });
  const icons = { storage: HardDrive, logs: ScrollText, godot: Gamepad2 };

  return (
    <div className="grid min-w-0 gap-3" data-registration-system={registration.registrationId}>
      <div className="flex flex-wrap gap-2">
        {offered.map(section => {
          const Icon = icons[section];
          return (
            <Button key={section} variant="outline" size="sm" aria-expanded={open.has(section)} aria-controls={open.has(section) ? `${baseId}-${section}` : undefined}
              aria-describedby={nameId} data-system-toggle={section} onClick={() => toggle(section)}>
              <Icon aria-hidden className="size-4" />{t(`accountSystem.${open.has(section) ? "hide" : "show"}.${section}`)}
            </Button>
          );
        })}
      </div>
      {open.has("storage") && offered.includes("storage") && (
        <StorageSection id={`${baseId}-storage`} registration={registration} permissions={permissions} view={view} worktrees={worktrees}
          session={session} revision={changes.storage} />
      )}
      {open.has("logs") && offered.includes("logs") && (
        <LogsSection key={JSON.stringify([startedAt(registration), registration.worktreePath])} id={`${baseId}-logs`} registration={registration} worktrees={worktrees} session={session} />
      )}
      {open.has("godot") && offered.includes("godot") && (
        <GodotSection id={`${baseId}-godot`} registration={registration} permissions={permissions} view={view} session={session} revision={changes.godot} />
      )}
      {notice && <p role="status" className="text-sm" data-system-notice>{notice}</p>}
    </div>
  );
}

const startedAt = (registration: Registration) => ("startedAt" in registration ? registration.startedAt : null);

function SectionFrame({ id, section, title, loading, refresh, children }: {
  id: string;
  section: Section;
  title: string;
  loading: boolean;
  /** Absent when the section has nothing this account may read. */
  refresh?: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <section id={id} aria-labelledby={`${id}-title`} aria-busy={loading} className="grid min-w-0 gap-3 rounded-md border border-border/70 p-3" data-system-section={section}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h4 id={`${id}-title`} className="text-sm font-medium">{title}</h4>
        {refresh && (
          <Button variant="ghost" size="sm" onClick={refresh} disabled={loading} data-system-refresh>
            {loading ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}
            {t("accountSystem.refresh")}
          </Button>
        )}
      </div>
      {children}
    </section>
  );
}

function ReadFailureAlert({ failure, stale }: { failure: string; stale: boolean }) {
  const { t } = useI18n();
  return (
    <Alert variant={stale ? "warning" : "destructive"} role="alert" data-system-read-failure>
      <AlertTriangle aria-hidden /><AlertDescription>{failure}{stale ? ` ${t("accountSystem.stale")}` : ""}</AlertDescription>
    </Alert>
  );
}

interface StorageSectionProps {
  id: string;
  registration: Registration;
  permissions: ReadonlySet<ProjectPermission>;
  view: RegistrationView;
  worktrees: RegistrationWorktrees | null;
  session: SystemSession | null;
  revision: number;
}

/** The chosen worktree of the ones this page already knows; listing them all is the project's own discovery. */
function StorageSection(props: StorageSectionProps) {
  const { t } = useI18n();
  const { id, registration, view, worktrees } = props;
  const selectId = useId();
  const [chosen, setChosen] = useState<string | null>(null);
  const known = [
    registration.worktreePath, "selectedWorktreePath" in registration ? registration.selectedWorktreePath : null, view.claimWorktreePath,
    ...(worktrees?.worktrees.map(tree => tree.path) ?? []),
  ].filter((path): path is string => path !== null);
  const paths = [...new Set(known)];
  const path = chosen !== null && paths.includes(chosen) ? chosen : paths[0];
  if (path === undefined) {
    return <SectionFrame id={id} section="storage" title={t("accountSystem.title.storage")} loading={false}>
      <p className="text-sm text-muted-foreground" data-storage-no-worktree>{t("accountSystem.noWorktree")}</p>
    </SectionFrame>;
  }
  return <WorktreeStorage key={path} {...props} path={path} choice={(
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={selectId}>{t("storage.worktree")}</Label>
      <Select value={path} onValueChange={setChosen}>
        <SelectTrigger id={selectId} className="w-full min-w-0 *:data-[slot=select-value]:min-w-0"><SelectValue /></SelectTrigger>
        <SelectContent>{paths.map(entry => <SelectItem key={entry} value={entry}>{entry}</SelectItem>)}</SelectContent>
      </Select>
      {worktrees === null && <p className="text-xs text-muted-foreground">{t("accountSystem.moreWorktrees")}</p>}
    </div>
  )} />;
}

function WorktreeStorage({ id, registration, permissions, view, worktrees, session, revision, path, choice }: StorageSectionProps & { path: string; choice: ReactNode }) {
  const { t } = useI18n();
  const registrationId = registration.registrationId;
  const readable = permissions.has("storage:read");
  const changes = useChangeRevision(["storage"], registrationId);
  const read = useSystemRead(session, "storage.read", { registrationId, worktreePaths: [path] }, {
    enabled: readable, revision: `${revision}:${changes}`, polls: ({ snapshots }) => snapshots[0].status === "pending" || snapshots[0].status === "scanning",
  });
  const measured = read.value && { ...read.value.snapshots[0], history: read.value.detail?.history ?? [], topDirectories: read.value.detail?.topDirectories ?? [] };
  const active = ["running", "starting", "stopping"].includes(registration.phase) && registration.worktreePath === path;
  const missing = worktrees?.worktrees.find(tree => tree.path === path)?.prunable === true;
  const blocked = missing ? "resourceView.missingBlock" : active ? "storage.stopBeforeDelete" : view.claimWorktreePath === path ? "storage.releaseBeforeDelete" : null;
  const target = { ...registrationTarget(registrationId, view.mappingVersion), worktreePath: path };
  const live = () => {
    if (!session) throw new SystemFailure(t("dashboard.sessionPending"), false);
    return session;
  };
  return (
    <SectionFrame id={id} section="storage" title={t("accountSystem.title.storage")} loading={read.loading} {...(readable ? { refresh: read.refresh } : {})}>
      {choice}
      {readable ? null : <p className="text-sm text-muted-foreground" data-storage-unreadable>{t("accountSystem.storageUnreadable")}</p>}
      {readable && !read.value && !read.failure && <p role="status" className="text-sm text-muted-foreground">{t("accountSystem.loading")}</p>}
      {read.failure && <ReadFailureAlert failure={read.failure} stale={read.value !== null} />}
      {read.exhausted && <p role="status" className="text-sm text-muted-foreground" data-system-poll-stopped>{t("accountSystem.pollStopped")}</p>}
      {(measured || permissions.has("storage:manage")) && (
        <WorktreeStoragePanel heading="h5" name={registration.name} worktreePath={path} selected={measured} blockedReason={blocked && t(blocked)} readOnly={missing} manageable={permissions.has("storage:manage")}
          refresh={async () => {
            await live().write("storage.refresh", target, result => t(result.outcome === "queued" ? "storage.refreshQueued" : "storage.alreadyPending"));
          }}
          deleteCache={async () => {
            await live().write("storage.cache_delete", { ...target, cache: "next" }, result => t(result.removed ? "storage.deleted" : "storage.nothingToDelete"));
          }} />
      )}
      {!permissions.has("storage:manage") && <p className="text-sm text-muted-foreground" data-storage-read-only>{t("accountSystem.storageReadOnly")}</p>}
    </SectionFrame>
  );
}

function LogsSection({ id, registration, worktrees, session }: { id: string; registration: Registration; worktrees: RegistrationWorktrees | null; session: SystemSession | null }) {
  const { t } = useI18n();
  const searchId = useId();
  const [query, setQuery] = useState("");
  const changes = useChangeRevision(["runtime", "logs"], registration.registrationId);
  const logs = useRuntimeLogs(session, registration.registrationId, `${registration.phase}:${changes}`, { fallback: LOGS_POLL_MS });
  return (
    <SectionFrame id={id} section="logs" title={t("accountSystem.title.logs")} loading={logs.loading} refresh={logs.refresh}>
      <p className="text-xs text-muted-foreground">{t("accountSystem.logsHint")}</p>
      <div className="space-y-1.5"><Label htmlFor={searchId}>{t("logsView.search")}</Label><Input id={searchId} type="search" value={query} onChange={event => setQuery(event.target.value)} /></div>
      <LogConsole heading="h5" name={registration.name} registrationId={registration.registrationId} port={registration.port} phase={registration.phase} startedAt={startedAt(registration)}
        noServer={"managedServer" in registration && !registration.managedServer}
        place={worktrees?.worktrees.find(tree => tree.path === registration.worktreePath)?.branch ?? registration.worktreePath}
        logs={logs} aggregate={false} query={query} clearQuery={() => setQuery("")} />
    </SectionFrame>
  );
}

function GodotSection({ id, registration, permissions, view, session, revision }: {
  id: string;
  registration: Registration;
  permissions: ReadonlySet<ProjectPermission>;
  view: RegistrationView;
  session: SystemSession | null;
  revision: number;
}) {
  const { t } = useI18n();
  const { registrationId, name, phase, port } = registration;
  const changes = useChangeRevision(["runtime", "metadata"], registrationId);
  const read = useSystemRead(session, "godot_web.status", { registrationId }, {
    revision: `${revision}:${phase}:${changes}`, polls: value => value.export?.state === "queued" || value.export?.state === "building",
  });
  const status = read.value;
  return (
    <SectionFrame id={id} section="godot" title={t("accountSystem.title.godot")} loading={read.loading} refresh={read.refresh}>
      {!status && !read.failure && <p role="status" className="text-sm text-muted-foreground">{t("accountSystem.loading")}</p>}
      {read.failure && <ReadFailureAlert failure={read.failure} stale={status !== null} />}
      {read.exhausted && <p role="status" className="text-sm text-muted-foreground" data-system-poll-stopped>{t("accountSystem.pollStopped")}</p>}
      {status && (status.configured
        ? <WebExportPanel heading="h5" name={name} registrationId={registrationId} mappingVersion={view.mappingVersion} port={port} running={phase === "running"}
          status={status.export} session={session} rebuildable={permissions.has("runtime:control")} />
        : <p className="text-sm text-muted-foreground" data-godot-not-configured>{t("accountSystem.godotNotConfigured")}</p>)}
      {status?.configured && (status.config === undefined
        ? <p className="text-sm text-muted-foreground" data-godot-config="hidden">{t("accountSystem.godotConfigHidden")}</p>
        : status.config && <GodotConfiguration config={status.config} />)}
      {status && permissions.has("config:write") && (
        <div className="flex flex-wrap items-center gap-2">
          <GodotWebSettingsDialog name={name} registrationId={registrationId} mappingVersion={view.mappingVersion} configured={status.configured}
            config={status.config} phase={phase} session={session} />
          <p className="min-w-0 text-xs text-muted-foreground">{t("accountSystem.godotConfigure")}</p>
        </div>
      )}
    </SectionFrame>
  );
}

function GodotConfiguration({ config }: { config: GodotWebConfig }) {
  const { t } = useI18n();
  const { exporter, watch } = config;
  const rows = [
    exporter.kind === "preset" ? [t("godotWeb.exporterPreset"), `${exporter.preset} · ${exporter.godotExecutable}`] : [t("godotWeb.exporterCommand"), exporter.command.join(" ")],
    ...(exporter.kind === "command" ? [[t("godotWeb.outputDirectory"), exporter.outputDirectory]] : []),
    [t("accountSystem.godotWatched"), watch.paths.join(", ")],
  ];
  return (
    <dl className="grid min-w-0 gap-x-4 gap-y-2 sm:grid-cols-2" data-godot-config="shown">
      {rows.map(([label, value]) => <div key={label} className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className="min-w-0 break-all font-mono text-sm">{value}</dd></div>)}
    </dl>
  );
}

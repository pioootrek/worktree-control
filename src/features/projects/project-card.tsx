"use client";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { EnvironmentSettingsDialog } from "@/features/environments/environment-settings-dialog";
import { FailureAlert } from "@/features/runtime/failure-alert";
import { TlsSettingsDialog } from "@/features/runtime/tls-settings-dialog";
import { GodotWebSettingsDialog } from "@/features/runtime/godot-web-settings-dialog";
import { WebExportPanel } from "@/features/runtime/web-export-panel";
import { useI18n } from "@/i18n/provider";
import { launchPresetOf, offered, readFailureText, tlsApplies, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SystemSession } from "@/features/system/system-session";
import type { ConfigurationControls } from "@/features/configuration/use-configuration-session";
import { AlertTriangle, LockKeyhole, Server, Unlink } from "lucide-react";
import { useState } from "react";
import { DiscoveryNotice } from "./discovery-notice";
import { READ_FAILURE_KEYS } from "./project-management-model";
import type { ReserveAction, RuntimeAction } from "./registration-actions";
import type { ForceTarget } from "./registry-claims";
import type { RegistrationControls } from "./use-registration-actions";
import { WorktreeOverview } from "./worktree-overview";

export function ProjectCard({
  snapshot,
  access,
  controls,
  configuration,
  onDiscover,
  setError,
  system,
  onOpenLogs,
  onDetach,
}: {
  snapshot: ConfiguredSnapshot;
  /** What the session may do; a denied control is left out. */
  access: SessionAccess;
  /** The registry's view of this registration's claim and the shared claim and runtime operations that act on it. */
  controls: RegistrationControls;
  /** The configuration operations (D3-6) of this session; the structure shown comes from the snapshot's `config.read`. */
  configuration: ConfigurationControls;
  /** Discovers the registration's worktrees and test presets again; the outcome shows in the snapshot. */
  onDiscover: () => void;
  setError: (message: string | null) => void;
  /** The system operations (D3-8a) of this session: Godot Web and the directory listing of the certificate picker. */
  system: SystemSession | null;
  onOpenLogs: (projectId: string) => void;
  /**
   * Opens project management on this card's registration (`project.id` is the registration ID) to detach it, with
   * the control that asked as the focus return target. Without it the card offers no removal; the dialog confirms the
   * detach and reports the change itself.
   */
  onDetach?: (registrationId: string, trigger: HTMLElement) => void;
}) {
  const { locale, t } = useI18n();
  const { project, runtime, worktrees } = snapshot;
  const { view } = controls;
  const heldByOther = view.relation === "other";
  const pin = view.claimWorktreePath;
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const isBusy = runtime.phase === "starting" || runtime.phase === "stopping" || pending !== null;
  const preset = launchPresetOf(snapshot);
  // Known to have no managed server; an unknown preset keeps the server controls and the controller decides.
  const noServer = preset === "none";
  const structure = snapshot.configuration;
  const may = (permission: Parameters<SessionAccess["project"]>[1]) => access.project(project.id, permission);

  const act = async (operation: RuntimeAction, worktreePath: string) => {
    setPendingPath(worktreePath);
    setPending(operation);
    try {
      await controls.operate(operation, worktreePath);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
      setPendingPath(null);
    }
  };

  const reserve = async (action: ReserveAction, worktreePath: string, target?: ForceTarget) => {
    setPending(action);
    try {
      await controls.reserve(action, worktreePath, target);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  };

  const projectHeaderActions = <>
    {offered(configuration.access.read) && <EnvironmentSettingsDialog name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} configuration={structure}
      phase={runtime.phase} session={configuration.session} access={configuration.access} />}
    {/* Not before the saved configuration was read: the dialog would offer the defaults in its place. */}
    {offered(may("config:write")) && (preset === "none" || (preset === "godot-web" && snapshot.godotWeb)) && <GodotWebSettingsDialog name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion}
      configured={preset === "godot-web"} config={snapshot.godotWeb?.config} phase={runtime.phase} session={system} />}
    {tlsApplies(preset) && <TlsSettingsDialog name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} configuration={structure}
      phase={runtime.phase} session={configuration.session} access={configuration.access} browse={system} />}
    {onDetach && offered(may("project:manage")) && <Button variant="ghost" size="icon" disabled={isBusy} aria-label={t("project.detach")} onClick={(event) => onDetach(project.id, event.currentTarget)}><Unlink aria-hidden /></Button>}
  </>;

  return (
    <Card data-project-id={project.id} className="min-w-0 overflow-hidden rounded-lg border-border bg-card/70 py-0 shadow-none backdrop-blur-sm">
      <CardHeader className="border-b border-border px-5 py-3 sm:px-6">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-full">
            <CardTitle className="flex items-center gap-2 break-all text-lg font-semibold tracking-tight">
              <Server className="size-5 shrink-0 text-primary" aria-hidden />
              {project.name}
            </CardTitle>
          </div>
          <details className="min-w-0 w-full max-w-full text-xs text-muted-foreground sm:w-auto">
            <summary className="w-fit cursor-pointer">{t("worktreeLayout.projectSettings")}</summary>
            <p className="mt-2 break-all font-mono">{t("worktreeLayout.projectPath")}: {project.repositoryPath ?? "—"}</p>
            <div className="mt-2 flex items-center gap-2">{projectHeaderActions}</div>
          </details>
        </div>
      </CardHeader>
      <CardContent className="px-0">
        <DiscoveryNotice snapshot={snapshot} className="mx-5 mt-5 w-auto sm:mx-6" />
        {snapshot.detailFailure && (
          <Alert variant="warning" className="mx-5 mt-5 w-auto sm:mx-6" data-detail-failure={snapshot.detailFailure}>
            <AlertTriangle aria-hidden />
            <AlertTitle>{t("registration.detailFailed")}</AlertTitle>
            <AlertDescription>{t(READ_FAILURE_KEYS[snapshot.detailFailure])}</AlertDescription>
          </Alert>
        )}
        {snapshot.configurationFailure && (
          <Alert variant="warning" className="mx-5 mt-5 sm:mx-6" data-configuration-failure={snapshot.configurationFailure}>
            <AlertTriangle aria-hidden />
            <AlertTitle>{t(structure ? "configuration.stale" : "configuration.unavailable")}</AlertTitle>
            <AlertDescription>{readFailureText(snapshot.configurationFailure, t)}</AlertDescription>
          </Alert>
        )}
        <div className="px-5 py-3 sm:px-6">
        {view.relation !== "none" && (
          <Alert variant={heldByOther ? "warning" : "default"} className="mb-4 py-2" data-claim={view.relation}>
            <LockKeyhole aria-hidden />
            <AlertTitle>{t(noServer
              ? heldByOther ? "registration.claimOtherNoServer" : "registration.claimOwnNoServer"
              : heldByOther ? "worktreeLayout.reservationBlocked" : "registration.claimOwnTitle")}</AlertTitle>
            <AlertDescription>
              {pin && <p className="break-words">{t("worktreeLayout.reservedBranch", { branch: worktrees.find((w) => w.path === pin)?.branch ?? t("overview.unknown") })}</p>}
              <details className="mt-1" onToggle={event => { if (event.currentTarget.open) void controls.load(); }}>
                <summary className="cursor-pointer">{t("worktreeLayout.reservationDetails")}</summary>
                <div className="mt-1 space-y-1 break-all text-xs">
                  {pin && <p>{t("project.pinnedTo", { path: pin })}</p>}
                  {view.holderKind && <p>{t("registration.heldBy", { holder: t(`registration.holder.${view.holderKind}`) })}</p>}
                  {view.own && <p>{t("project.expires", { time: new Date(view.own.expiresAt).toLocaleTimeString(locale === "pl" ? "pl-PL" : "en-US") })}</p>}
                  {!pin && <p>{t("registration.pinUnknown")}</p>}
                </div>
              </details>
            </AlertDescription>
          </Alert>
        )}
        {preset === "godot-web" && !snapshot.godotWeb && !snapshot.godotWebFailure && <p role="status" className="mb-4 text-sm text-muted-foreground" data-godot-web-unread>{t("accountSystem.loading")}</p>}
        {preset === "godot-web" && snapshot.godotWeb && <WebExportPanel name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} port={project.port}
          running={runtime.phase === "running"} status={snapshot.godotWeb.export ?? null} session={system} rebuildable={offered(may("runtime:control"))} />}
        {snapshot.godotWebFailure && <p className="mb-4 text-sm text-muted-foreground" data-godot-web-failure={snapshot.godotWebFailure}>{t("webExport.readFailed")} {t(READ_FAILURE_KEYS[snapshot.godotWebFailure])}</p>}
        {runtime.failure && <FailureAlert className="mt-4" port={project.port} executable={structure?.executable ?? null} failure={runtime.failure} />}

        <WorktreeOverview snapshots={[snapshot]} rowActions={() => ({ view: { ...view, access }, ready: controls.ready, pendingPath, busy: isBusy, onOperate: (operation, path) => void act(operation, path), onReserve: (action, path, target) => void reserve(action, path, target), onLoadClaim: () => void controls.load(), prepareForce: controls.prepareForce, owner: controls.owner })} busy={isBusy} refreshing={snapshot.discovery.loading} onRefresh={onDiscover} onOpenLogs={onOpenLogs} />
        </div>
      </CardContent>
    </Card>
  );
}

"use client";

import { Metric } from "@/components/metric";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ProjectSection } from "@/features/dashboard/project-navigation";
import type { Mutate } from "@/features/control-client";
import { EnvironmentSettingsDialog } from "@/features/environments/environment-settings-dialog";
import { localizedFailure } from "@/features/runtime/localized-failure";
import { RuntimeBadge } from "@/features/runtime/runtime-badge";
import { TlsSettingsDialog } from "@/features/runtime/tls-settings-dialog";
import { GodotWebSettingsDialog } from "@/features/runtime/godot-web-settings-dialog";
import { WebExportPanel } from "@/features/runtime/web-export-panel";
import { useI18n } from "@/i18n/provider";
import { launchPresetOf, readFailureText, tlsApplies, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SystemSession } from "@/features/system/system-session";
import type { ConfigurationControls } from "@/features/configuration/use-configuration-session";
import { AlertTriangle, Clock, GitBranch, LockKeyhole, Play, RefreshCw, RotateCcw, Server, Square, Unlink, UnlockKeyhole } from "lucide-react";
import { useState } from "react";
import { ForceReleaseDialog, ForceStopDialog } from "./confirm-dialog";
import { useForceTarget } from "./use-force-target";
import type { ReserveAction, RuntimeAction } from "./registration-actions";
import type { ForceTarget } from "./registry-claims";
import type { RegistrationControls } from "./use-registration-actions";
import { WorktreeOverview } from "./worktree-overview";

export function ProjectCard({
  snapshot,
  section,
  controls,
  configuration,
  mutate,
  setError,
  system,
  onOpenLogs,
  onDetach,
}: {
  snapshot: ConfiguredSnapshot;
  section: ProjectSection;
  /** The registry's view of this registration's claim and the shared claim and runtime operations that act on it. */
  controls: RegistrationControls;
  /** The configuration operations (D3-6) of this session; the structure shown comes from the snapshot's `config.read`. */
  configuration: ConfigurationControls;
  mutate: Mutate;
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
  const [forceOpen, setForceOpen] = useState(false);
  const force = useForceTarget(controls);
  const [forceStopOpen, setForceStopOpen] = useState(false);
  const initial = project.selectedWorktreePath ?? worktrees[0]?.path ?? "";
  const [selected, setSelected] = useState(initial);
  const [pendingPath, setPendingPath] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const selectedWorktree = worktrees.find((worktree) => worktree.path === selected);
  const isBusy = runtime.phase === "starting" || runtime.phase === "stopping" || pending !== null;
  const preset = launchPresetOf(snapshot);
  // Known to have no managed server; an unknown preset keeps the server controls and the controller decides.
  const noServer = preset === "none";
  const structure = snapshot.configuration;
  const failureCopy = runtime.failure ? localizedFailure(project, structure?.executable ?? null, runtime.failure, t) : null;
  const metadata = snapshot.metadata;
  const hasActiveRuntime = runtime.phase === "running" || runtime.phase === "starting" || runtime.phase === "stopping";

  const refreshMetadata = async () => {
    setPending("metadata");
    try {
      await mutate(
        `/api/projects/${project.id}/metadata/refresh`,
        {},
        t("metadata.refreshed", { name: project.name }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(null);
    }
  };

  const act = async (operation: RuntimeAction, worktreePath = selected) => {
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

  const reserve = async (action: ReserveAction, worktreePath = selected, target?: ForceTarget) => {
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
    <EnvironmentSettingsDialog name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} configuration={structure}
      phase={runtime.phase} session={configuration.session} access={configuration.access} />
    {(preset === "none" || preset === "godot-web") && <GodotWebSettingsDialog name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion}
      configured={preset === "godot-web"} config={project.godotWeb} phase={runtime.phase} session={system} />}
    {tlsApplies(preset) && <TlsSettingsDialog name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} configuration={structure}
      phase={runtime.phase} session={configuration.session} access={configuration.access} browse={system} />}
    {onDetach && <Button variant="ghost" size="icon" disabled={isBusy} aria-label={t("project.detach")} onClick={(event) => onDetach(project.id, event.currentTarget)}><Unlink aria-hidden /></Button>}
  </>;

  return (
    <Card data-project-id={project.id} className="min-w-0 overflow-hidden rounded-lg border-border bg-card/70 py-0 shadow-none backdrop-blur-sm">
      <CardHeader className={`border-b border-border px-5 sm:px-6 ${section === "worktrees" ? "py-3" : "py-5"}`}>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 max-w-full">
            <CardTitle className={`flex items-center gap-2 break-all font-semibold tracking-tight ${section === "worktrees" ? "text-lg" : "text-xl sm:text-2xl"}`}>
              <Server className="size-5 shrink-0 text-primary" aria-hidden />
              {project.name}
            </CardTitle>
            {section !== "worktrees" ? <CardDescription className="mt-1 truncate font-mono text-xs" title={project.repositoryPath}>
              {project.repositoryPath}
            </CardDescription> : null}
          </div>
          {section === "worktrees" ? <details className="min-w-0 w-full max-w-full text-xs text-muted-foreground sm:w-auto">
            <summary className="w-fit cursor-pointer">{t("worktreeLayout.projectSettings")}</summary>
            <p className="mt-2 break-all font-mono">{t("worktreeLayout.projectPath")}: {project.repositoryPath}</p>
            <div className="mt-2 flex items-center gap-2">{projectHeaderActions}</div>
          </details> : <div className="flex shrink-0 items-center gap-2">{projectHeaderActions}</div>}
        </div>
      </CardHeader>
      <CardContent className="px-0">
        {metadata?.status === "stale" && !metadata.error && !snapshot.discoveryError && metadata.lastSuccessfulAt ? (
          null
        ) : metadata && metadata.status !== "fresh" && (
          <Alert variant="warning" className="mx-5 mt-5 sm:mx-6">
            <AlertTriangle aria-hidden />
            <AlertTitle>{t(`metadata.${metadata.status}`)}</AlertTitle>
            <AlertDescription>
              {metadata.lastSuccessfulAt
                ? t("metadata.lastSuccess", { time: new Date(metadata.lastSuccessfulAt).toLocaleString(locale === "pl" ? "pl-PL" : "en-US") })
                : t("metadata.noSuccess")}
            </AlertDescription>
          </Alert>
        )}
        {snapshot.configurationFailure && (
          <Alert variant="warning" className="mx-5 mt-5 sm:mx-6" data-configuration-failure={snapshot.configurationFailure}>
            <AlertTriangle aria-hidden />
            <AlertTitle>{t(structure ? "configuration.stale" : "configuration.unavailable")}</AlertTitle>
            <AlertDescription>{readFailureText(snapshot.configurationFailure, t)}</AlertDescription>
          </Alert>
        )}
        {snapshot.discoveryError && (
          <Alert variant="destructive" className="mx-5 mt-5 sm:mx-6"><AlertTriangle aria-hidden /><AlertDescription>{snapshot.discoveryError}</AlertDescription></Alert>
        )}
        {section !== "worktrees" && <div className="mx-5 mt-5 grid gap-4 rounded-md border border-border bg-background/35 px-5 py-4 sm:mx-6 lg:grid-cols-[minmax(0,1.4fr)_repeat(2,minmax(120px,.6fr))] lg:items-center">
          <div>
            <p className="mb-2 font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">{t("project.runningServer")}</p>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
              <RuntimeBadge phase={runtime.phase} noServer={noServer} />
              <span className="flex min-w-0 items-center gap-2 font-mono text-sm font-medium">
                <GitBranch className="size-4 text-muted-foreground" aria-hidden />
                <span className="truncate">{worktrees.find((worktree) => worktree.path === runtime.worktreePath)?.branch ?? t("project.noRuntime")}</span>
              </span>
            </div>
          </div>
          <Metric label={t("project.port")} value={noServer ? t("project.unusedPort") : String(project.port)} />
          <Metric label={t("project.protocol")} value={noServer || !structure ? "—" : structure.tlsMode === "off" ? "HTTP" : "HTTPS"} />
        </div>}

        <div className={`px-5 sm:px-6 ${section === "worktrees" ? "py-3" : "py-5"}`}>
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
        {preset === "godot-web" && <WebExportPanel name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} port={project.port}
          running={runtime.phase === "running"} status={snapshot.webExport ?? null} session={system} />}
        {section !== "worktrees" && selectedWorktree?.dirty && (
          <Alert variant="warning" className="mb-4">
            <AlertTriangle aria-hidden />
            <AlertDescription>{t("project.dirtyWarning")}</AlertDescription>
          </Alert>
        )}

            {failureCopy && runtime.failure ? (
              <Alert variant="destructive" className="mt-4">
                <AlertTriangle aria-hidden />
                <AlertTitle>{failureCopy.title}</AlertTitle>
                <AlertDescription className="space-y-2">
                  <p>{failureCopy.message}</p>
                  <p><span className="font-medium">{t("project.actionHint")}</span> {failureCopy.suggestion}</p>
                  <details>
                    <summary className="cursor-pointer select-none text-xs">{t("project.technicalDetails")}</summary>
                    <p className="mt-1 font-mono text-xs">{runtime.failure.technicalDetails}</p>
                  </details>
                </AlertDescription>
              </Alert>
            ) : runtime.error ? (
              <p className="mt-4 text-sm text-destructive">{runtime.error}</p>
            ) : null}

        {section === "worktrees" && <WorktreeOverview snapshots={[snapshot]} rowActions={() => ({ view, ready: controls.ready, pendingPath, busy: isBusy, onOperate: (operation, path) => void act(operation, path), onReserve: (action, path, target) => void reserve(action, path, target), onLoadClaim: () => void controls.load(), prepareForce: controls.prepareForce, owner: controls.owner })} busy={isBusy} refreshing={metadata?.status === "refreshing"} onRefresh={() => void refreshMetadata()} onOpenLogs={onOpenLogs} />}

        {section !== "worktrees" && <><div className="mt-4 grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
          <div className="min-w-0 space-y-2">
            <Label htmlFor={`worktree-${project.id}`}>{t("project.selectedWorktree")}</Label>
            <Select value={selected} onValueChange={setSelected} disabled={isBusy || worktrees.length === 0}>
              <SelectTrigger id={`worktree-${project.id}`} className="w-full min-w-0 *:data-[slot=select-value]:min-w-0">
                <SelectValue placeholder={t("project.noWorktree")} />
              </SelectTrigger>
              <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">
                {worktrees.map((worktree) => (
                  <SelectItem className="min-w-0 *:[span]:last:min-w-0" key={worktree.path} value={worktree.path} disabled={worktree.prunable}>
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate" title={worktree.branch ?? "detached HEAD"}>{worktree.branch ?? "detached HEAD"}</span>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">{worktree.shortHead}</span>
                      {worktree.dirty && <span className="shrink-0 text-warning-foreground">● dirty</span>}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-wrap gap-2">
            {!noServer && <>{runtime.phase === "running" ? (
              <Button variant="outline" onClick={() => void act("stop")} disabled={isBusy || heldByOther || !controls.ready}><Square aria-hidden />Stop</Button>
            ) : (
              <Button onClick={() => void act("start")} disabled={isBusy || !selected || heldByOther || !controls.ready}><Play aria-hidden />Start</Button>
            )}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button variant="outline" size="icon" aria-label={t("project.restart")} onClick={() => void act("restart")} disabled={isBusy || !selected || heldByOther || !controls.ready}>
                  <RotateCcw aria-hidden />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("project.restart")}</TooltipContent>
            </Tooltip>
            <Button variant="secondary" onClick={() => void act("switch")} disabled={isBusy || !selected || runtime.worktreePath === selected || heldByOther || !controls.ready}>
              <RefreshCw aria-hidden />{t("project.switch")}
            </Button></>}
          </div>
        </div>

        <div data-operation-target className="-mx-5 mt-6 flex flex-wrap items-center justify-between gap-4 border-y border-border bg-background/30 px-5 py-4 sm:-mx-6 sm:px-6">
          <div className="min-w-0">
            <p className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">{t("project.operationTarget")}</p>
            <p className="mt-1 truncate font-mono text-sm font-medium" title={selectedWorktree?.path}>{selectedWorktree?.branch ?? t("project.noSelection")} <span className="text-muted-foreground">· {selectedWorktree?.shortHead ?? "—"}</span></p>
          </div>
          <p className="text-sm text-muted-foreground">
            {noServer ? t("project.verificationOnly") : !hasActiveRuntime
              ? t("project.noActiveServer")
              : runtime.worktreePath && runtime.worktreePath !== selected
              ? t("project.transition", { from: worktrees.find((worktree) => worktree.path === runtime.worktreePath)?.branch ?? "—", to: selectedWorktree?.branch ?? "—" })
              : t("project.noTransition")}
          </p>
        </div>

        </>}
        {section !== "worktrees" && <Separator className="my-5" />}

        {section !== "worktrees" && <div className="mt-5 flex items-center justify-between gap-3 border-t border-border pt-4">
          <p className="truncate text-xs text-muted-foreground" title={selectedWorktree?.path}>{selectedWorktree?.path ?? t("project.noSelection")}</p>
          {view.relation === "none" ? (
            // An archived project's claims can only be released: nothing is acquired there.
            !view.archived && (
              <Button size="sm" variant="ghost" onClick={() => void reserve("acquire")} disabled={isBusy || !selected || !controls.ready}>
                <LockKeyhole aria-hidden />{t("project.reserve")}
              </Button>
            )
          ) : view.relation === "own" ? (
            <div className="flex shrink-0 items-center gap-1">
              {!view.archived && (
                <Button size="sm" variant="ghost" onClick={() => void reserve("renew")} disabled={isBusy || !controls.ready}>
                  <Clock aria-hidden />{t("registration.renew")}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => void reserve("release")} disabled={isBusy || !controls.ready}>
                <UnlockKeyhole aria-hidden />{t("project.release")}
              </Button>
            </div>
          ) : (
            // Two separate human-only actions on another session's claim: releasing the claim leaves the server running,
            // stopping the server leaves the claim held.
            <div className="flex shrink-0 items-center gap-1">
              <Button size="sm" variant="ghost" onClick={() => { force.prepare(); setForceOpen(true); }} disabled={isBusy || !controls.ready}>
                <UnlockKeyhole aria-hidden />{t("project.forceRelease")}
              </Button>
              {!noServer && hasActiveRuntime && (
                <Button size="sm" variant="ghost" onClick={() => { void controls.load(); setForceStopOpen(true); }} disabled={isBusy || !controls.ready}>
                  <Square aria-hidden />{t("registration.forceStop")}
                </Button>
              )}
            </div>
          )}
          <ForceReleaseDialog open={forceOpen} onOpenChange={open => { setForceOpen(open); if (!open) force.reset(); }} target={force} name={project.name}
            disabled={isBusy} onReload={force.prepare} onConfirm={() => { if (force.target) void reserve("force-release", selected, force.target); }} />
          <ForceStopDialog open={forceStopOpen} onOpenChange={setForceStopOpen} holderKind={view.holderKind} name={project.name}
            disabled={isBusy} onConfirm={() => void act("force-stop", runtime.worktreePath ?? selected)} />
        </div>}
        </div>
      </CardContent>
    </Card>
  );
}

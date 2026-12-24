"use client";

import { AlertTriangle } from "lucide-react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Value } from "@/components/value";
import { launchPresetOf, offered, readFailureText, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { WebExportPanel } from "@/features/runtime/web-export-panel";
import type { SystemSession } from "@/features/system/system-session";
import { useI18n } from "@/i18n/provider";
import { DiscoveryNotice } from "./discovery-notice";
import { READ_FAILURE_KEYS } from "./project-management-model";
import { RegistrationStrip } from "./registration-strip";
import type { RegistrationControls } from "./use-registration-actions";
import { useWorktreeActionHost } from "./worktree-action-host";
import { WorktreeOverview } from "./worktree-overview";

/** One registration: its server and claim, what could not be read, and its worktrees. */
export function ProjectCard({ snapshot, access, controls, system, onDiscover, onOpenLogs }: {
  snapshot: ConfiguredSnapshot;
  /** What the session may do; a denied control is left out. */
  access: SessionAccess;
  /** The registry's view of this registration's claim and the shared claim and runtime operations that act on it. */
  controls: RegistrationControls;
  /** Rebuilds the Godot Web export. */
  system: SystemSession | null;
  /** Discovers the registration's worktrees and test presets again; the outcome shows in the snapshot. */
  onDiscover: () => void;
  onOpenLogs: (registrationId: string) => void;
}) {
  const { t } = useI18n();
  const host = useWorktreeActionHost();
  const { project, runtime, configuration, godotWeb, godotWebFailure, detailFailure, configurationFailure } = snapshot;
  const { view } = controls;
  const pending = host.pendingOf(project.id);
  const busy = pending !== null || runtime.phase === "starting" || runtime.phase === "stopping";
  const reserving = pending !== null && ["acquire", "renew", "release", "force-release"].includes(pending.id);
  const target = (path: string) => ({ registrationId: project.id, path });

  return (
    <section data-project-id={project.id} aria-labelledby={`project-${project.id}`} className="grid min-w-0 gap-4">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <h2 id={`project-${project.id}`} className="min-w-0 text-base font-semibold break-words">{project.name}</h2>
        {project.repositoryPath && <Value kind="path" value={project.repositoryPath} hideLabel className="text-muted-foreground" />}
      </div>
      <RegistrationStrip snapshot={snapshot} controls={controls}
        onOpenLogs={offered(access.project(project.id, "logs:read")) ? () => onOpenLogs(project.id) : undefined} />
      <DiscoveryNotice snapshot={snapshot} />
      {detailFailure && (
        <Alert variant="warning" data-detail-failure={detailFailure}>
          <AlertTriangle aria-hidden />
          <AlertTitle>{t("registration.detailFailed")}</AlertTitle>
          <AlertDescription>{t(READ_FAILURE_KEYS[detailFailure])}</AlertDescription>
        </Alert>
      )}
      {configurationFailure && (
        <Alert variant="warning" data-configuration-failure={configurationFailure}>
          <AlertTriangle aria-hidden />
          <AlertTitle>{t(configuration ? "configuration.stale" : "configuration.unavailable")}</AlertTitle>
          <AlertDescription>{readFailureText(configurationFailure, t)}</AlertDescription>
        </Alert>
      )}
      {launchPresetOf(snapshot) === "godot-web" && (godotWeb
        ? <WebExportPanel name={project.name} registrationId={project.id} mappingVersion={view.mappingVersion} port={project.port} running={runtime.phase === "running"}
            status={godotWeb.export ?? null} session={system} rebuildable={offered(access.project(project.id, "runtime:control"))} />
        : !godotWebFailure && <p role="status" className="text-sm text-muted-foreground" data-godot-web-unread>{t("accountSystem.loading")}</p>)}
      {godotWebFailure && <p className="text-sm text-muted-foreground" data-godot-web-failure={godotWebFailure}>{t("webExport.readFailed")} {t(READ_FAILURE_KEYS[godotWebFailure])}</p>}
      <WorktreeOverview snapshots={[snapshot]} busy={busy} refreshing={snapshot.discovery.loading} onRefresh={onDiscover} onOpenLogs={onOpenLogs}
        rowActions={() => ({
          view: { ...view, access }, ready: controls.ready, owner: controls.owner, busy, pendingPath: pending && !reserving ? pending.path : null,
          onOperate: (operation, path) => void host.send(operation, target(path)),
          onReserve: (action, path, force) => void host.send(action, target(path), force),
          onLoadClaim: () => void controls.load(), prepareForce: controls.prepareForce,
        })} />
    </section>
  );
}

"use client";

import { CircleAlert } from "lucide-react";
import { Fragment } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useI18n } from "@/i18n/provider";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { localizedFailure } from "@/features/runtime/localized-failure";
import { DiscoveryNotice } from "./discovery-notice";
import type { RegistrationControls } from "./use-registration-actions";
import { useWorktreeActionHost } from "./worktree-action-host";
import { WorktreeOverview } from "./worktree-overview";

export function AllProjectsWorktrees({ snapshots, controlsFor, onDiscover, onOpenLogs }: {
  snapshots: ConfiguredSnapshot[];
  /** Unused since the action host acts for the rows; `WorktreesPage` still passes both. */
  access?: SessionAccess;
  setError?: (message: string | null) => void;
  /** The registry's claim view and the shared claim and runtime operations of one registration. */
  controlsFor: (registrationId: string, name: string) => RegistrationControls;
  /** Discovers the worktrees and test presets of the named registrations again; each outcome shows in its snapshot. */
  onDiscover: (registrationIds: readonly string[]) => void;
  onOpenLogs: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const host = useWorktreeActionHost();
  return <div data-all-projects className="grid min-w-0 gap-3">
    {snapshots.map((snapshot) => <Fragment key={snapshot.project.id}>
      <DiscoveryNotice snapshot={snapshot} name={snapshot.project.name} />
      {snapshot.runtime.failure && <Alert variant="destructive" className="py-2" data-runtime-failure={snapshot.runtime.failure.code}><CircleAlert aria-hidden /><AlertTitle>{snapshot.project.name}</AlertTitle><AlertDescription>{localizedFailure(snapshot.project.port, snapshot.configuration?.executable ?? null, snapshot.runtime.failure, t).title}</AlertDescription></Alert>}
    </Fragment>)}
    <WorktreeOverview snapshots={snapshots} aggregate busy={snapshots.some(({ project }) => host.pendingOf(project.id) !== null)} refreshing={snapshots.some((s) => s.discovery.loading)}
      onRefresh={() => onDiscover(snapshots.map((s) => s.project.id))} onOpenLogs={onOpenLogs} viewOf={({ project }) => controlsFor(project.id, project.name).view} />
  </div>;
}

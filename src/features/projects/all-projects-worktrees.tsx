"use client";

import { Fragment, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Card, CardContent } from "@/components/ui/card";
import { useI18n } from "@/i18n/provider";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { localizedFailure } from "@/features/runtime/localized-failure";
import { DiscoveryNotice } from "./discovery-notice";
import type { RegistrationControls } from "./use-registration-actions";
import { WorktreeOverview } from "./worktree-overview";

export function AllProjectsWorktrees({ snapshots, access, controlsFor, onDiscover, setError, onOpenLogs }: {
  snapshots: ConfiguredSnapshot[];
  access: SessionAccess;
  /** The registry's claim view and the shared claim and runtime operations of one registration. */
  controlsFor: (registrationId: string, name: string) => RegistrationControls;
  /** Discovers the worktrees and test presets of the named registrations again; each outcome shows in its snapshot. */
  onDiscover: (registrationIds: readonly string[]) => void;
  setError: (message: string | null) => void;
  onOpenLogs: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState<{ projectId: string; path: string | null } | null>(null);
  const request = async (snapshot: ConfiguredSnapshot, path: string, send: (controls: RegistrationControls) => Promise<void>, operation: boolean) => {
    setPending({ projectId: snapshot.project.id, path: operation ? path : null });
    try {
      await send(controlsFor(snapshot.project.id, snapshot.project.name));
    } catch (cause) {
      setError(`${snapshot.project.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setPending(null);
    }
  };
  return <Card data-all-projects className="min-w-0 shadow-none">
    <CardContent className="space-y-4">
      {snapshots.map((snapshot) => <Fragment key={snapshot.project.id}>
        <DiscoveryNotice snapshot={snapshot} name={snapshot.project.name} />
        {snapshot.runtime.failure && <Alert variant="warning" data-runtime-failure={snapshot.runtime.failure.code}><AlertTitle>{snapshot.project.name}</AlertTitle><AlertDescription>{localizedFailure(snapshot.project.port, snapshot.configuration?.executable ?? null, snapshot.runtime.failure, t).title}</AlertDescription></Alert>}
      </Fragment>)}
      <WorktreeOverview snapshots={snapshots} aggregate busy={pending !== null} refreshing={snapshots.some((s) => s.discovery.loading)} onRefresh={() => onDiscover(snapshots.map((s) => s.project.id))} onOpenLogs={onOpenLogs}
        rowActions={(snapshot) => {
          const controls = controlsFor(snapshot.project.id, snapshot.project.name);
          return {
            view: { ...controls.view, access },
            ready: controls.ready,
            busy: pending !== null || ["starting", "stopping"].includes(snapshot.runtime.phase),
            pendingPath: pending?.projectId === snapshot.project.id ? pending.path : null,
            onOperate: (operation, path) => void request(snapshot, path, current => current.operate(operation, path), true),
            onReserve: (action, path, target) => void request(snapshot, path, current => current.reserve(action, path, target), false),
            onLoadClaim: () => void controls.load(),
            prepareForce: controls.prepareForce,
            owner: controls.owner,
          };
        }} />
    </CardContent>
  </Card>;
}

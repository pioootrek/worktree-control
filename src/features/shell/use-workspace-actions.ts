"use client";

import { useCallback, useMemo } from "react";

import { offered } from "@/features/configuration/configuration-model";
import { useConfigurationSession, type ConfigurationControls } from "@/features/configuration/use-configuration-session";
import type { useWorkspace } from "@/features/dashboard/use-dashboard";
import { projectRegistrations, type ClaimedRegistrationStatus } from "@/features/projects/project-reads-client";
import type { RegistrationView } from "@/features/projects/registry-claims";
import { useClaimRenewal } from "@/features/projects/use-claim-renewal";
import { useRegistrationActions } from "@/features/projects/use-registration-actions";
import { useSystemSession } from "@/features/system/system-session";
import { ownReservation } from "@/features/verification/own-reservation";
import type { EnqueueControls } from "@/features/verification/test-panel";
import { useTestRunSession } from "@/features/verification/test-run-session";

export type Workspace = ReturnType<typeof useWorkspace>;

/**
 * Everything the session can send, under its own credential and the tab's coordination handle, with the claim renewal
 * that follows the user's work.
 */
export function useWorkspaceActions(workspace: Workspace) {
  const { access, knowledge, registryParents, registryViews, notify, refreshProjects, refreshRegistration, refreshConfiguration, refreshTests, refreshSystem } = workspace;
  const sender = {
    credential: knowledge?.credential ?? null, tab: knowledge?.coordination ?? null, notify, onSessionLost: knowledge?.onSessionLost ?? refreshProjects,
  };

  const resolveDetail = useCallback(async (registrationId: string, signal?: AbortSignal): Promise<ClaimedRegistrationStatus | null> => {
    const projectId = registryParents.get(registrationId);
    // A registration of no project carries its claim fields in the list; there is no detail to read for it.
    if (!knowledge || !projectId) return null;
    const result = await projectRegistrations(knowledge.credential, projectId, { tab: knowledge.coordination, ...(signal ? { signal } : {}) });
    const found = result.registrations.find(entry => entry.registrationId === registrationId);
    return found && "selectedWorktreePath" in found ? found : null;
  }, [knowledge, registryParents]);
  const { controlsFor, renewOwn } = useRegistrationActions({ ...sender, views: registryViews, onChanged: refreshRegistration, resolveDetail });
  const configurationSession = useConfigurationSession({ ...sender, onChanged: refreshConfiguration });
  // The tab's coordination session originates every run it enqueues and alone may cancel it.
  const testRunSession = useTestRunSession({ ...sender, onChanged: refreshTests });
  const systemSession = useSystemSession({ ...sender, onChanged: refreshSystem });

  const configurationFor = (registrationId: string): ConfigurationControls => ({
    session: configurationSession, access: access.configuration(registrationId), mappingVersion: id => registryViews.get(id)?.mappingVersion ?? null,
  });
  // An enqueue presents this session's exact own claim only when it pins the run's worktree.
  const enqueue = useMemo<EnqueueControls>(() => ({
    session: testRunSession,
    reservation: (registrationId, worktreePath) => ownReservation(registryViews.get(registrationId), worktreePath, () => resolveDetail(registrationId)),
  }), [registryViews, resolveDetail, testRunSession]);

  // Own claims are renewed only while the user works (a click or a key press), and only in a live session. An archived
  // project's claims are never renewed; they may only be released.
  const renewable = (view: RegistrationView) => !view.archived && offered(access.project(view.registrationId, "claims:manage"));
  useClaimRenewal({ views: registryViews, enabled: knowledge !== null, allowed: renewable, renew: renewOwn });

  return { controlsFor, configurationFor, testRunSession, systemSession, enqueue };
}

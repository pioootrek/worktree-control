"use client";

import { offered } from "@/features/configuration/configuration-model";
import { AccountAdministration, AccountSecurity, ProjectRolesView } from "./lazy-parts";
import type { ViewProps } from "./view-props";

export function AccountsPage({ session, workspace: { access, loseSession }, openView }: ViewProps) {
  return (
    <AccountAdministration credential={session.credential} currentAccountId={access.accountId} onSessionLost={loseSession} onReauthenticate={() => session.end("signOut")}
      onManageProject={access.accountId === null ? undefined : projectId => openView("roles", { rolesProject: projectId })} />
  );
}

export function RolesPage({ session, workspace: { access, loseSession, registryProjects }, rolesProject, openView }: ViewProps) {
  // The rights on a project are known through its registrations; without any, the controller's answer tells.
  const manageable = registryProjects.flatMap(({ projectId, name, registrationIds: [registration] }) => (
    projectId !== null && (registration === undefined || offered(access.installation("accounts:manage")) || offered(access.project(registration, "roles:manage"))) ? [{ id: projectId, name }] : []));
  return access.accountId !== null && (
    <ProjectRolesView credential={session.credential} currentAccountId={access.accountId} projectId={rolesProject} projects={manageable}
      onOpenProject={projectId => openView("roles", { rolesProject: projectId })} onSessionLost={() => loseSession()} onReauthenticate={() => session.end("signOut")} />
  );
}

/** An enrollment ends every session of the account, so it hands back to sign-in. */
export function SecurityPage({ workspace: { loseSession } }: ViewProps) {
  return <AccountSecurity onEnrollmentComplete={loseSession} onSessionLost={() => loseSession()} />;
}

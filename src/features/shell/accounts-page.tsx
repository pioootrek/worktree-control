"use client";

import { AccountSecurity } from "@/features/account/account-security";
import { AccountAdministration } from "@/features/account-admin/account-administration";
import { InstallationAccountsSection } from "@/features/account-admin/installation-accounts-section";
import { ProjectRolesView } from "@/features/account-admin/project-roles";
import { offered } from "@/features/configuration/configuration-model";
import { OPEN_ACCESS } from "@/features/dashboard/installation-session";
import type { ViewProps } from "./view-props";

/** The installation reads the accounts; a signed-in administrator also changes them. */
export function AccountsPage({ installation, account, openView }: ViewProps) {
  if (installation) return <InstallationAccountsSection token={installation.token} openAccess={OPEN_ACCESS} split />;
  return account && (
    <AccountAdministration currentAccountId={account.id} onSessionLost={account.onSessionLost} onReauthenticate={account.onReauthenticate}
      onManageProject={projectId => openView("roles", { rolesProject: projectId })} />
  );
}

export function RolesPage({ account, workspace: { access, registryProjects }, rolesProject, openView }: ViewProps) {
  // The rights on a project are known through its registrations; without any, the controller's answer tells.
  const manageable = registryProjects.flatMap(({ projectId, name, registrationIds: [registration] }) => (
    projectId !== null && (registration === undefined || offered(access.installation("accounts:manage")) || offered(access.project(registration, "roles:manage"))) ? [{ id: projectId, name }] : []));
  return account && (
    <ProjectRolesView currentAccountId={account.id} projectId={rolesProject} projects={manageable} onOpenProject={projectId => openView("roles", { rolesProject: projectId })}
      onSessionLost={() => account.onSessionLost()} onReauthenticate={account.onReauthenticate} />
  );
}

/** An enrollment ends every session of the account, so it hands back to sign-in. */
export function SecurityPage({ account }: ViewProps) {
  return account && <AccountSecurity onEnrollmentComplete={account.onSessionLost} onSessionLost={() => account.onSessionLost()} />;
}

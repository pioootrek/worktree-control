"use client";

import { AccountSecurity } from "@/features/account/account-security";
import { AccountAdministration } from "@/features/account-admin/account-administration";
import { InstallationAccountsSection } from "@/features/account-admin/installation-accounts-section";
import { ProjectRolesView } from "@/features/account-admin/project-roles";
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

export function RolesPage({ account, rolesProject, openView }: ViewProps) {
  return account && (
    <ProjectRolesView currentAccountId={account.id} projectId={rolesProject} onOpenProject={projectId => openView("roles", { rolesProject: projectId })}
      onSessionLost={() => account.onSessionLost()} onReauthenticate={account.onReauthenticate} />
  );
}

/** An enrollment ends every session of the account, so it hands back to sign-in. */
export function SecurityPage({ account }: ViewProps) {
  return account && <AccountSecurity onEnrollmentComplete={account.onSessionLost} onSessionLost={() => account.onSessionLost()} />;
}

"use client";

import { CommandsProvider } from "@/features/commands";
import { SignInScreen } from "@/features/shell/sign-in-screen";
import { WorkspaceShell } from "@/features/shell/workspace-shell";
import { useI18n } from "@/i18n/provider";
import { useInstallationSession } from "./use-installation-session";

/** The dashboard of the installation's own credential, or of an installation in open mode. */
export function Dashboard() {
  const { t } = useI18n();
  const { session, token, accessRequired, userBackupsSession, signIn, signOut } = useInstallationSession();
  if (!session) return <SignInScreen required={accessRequired} onSubmit={signIn} userBackupsSession={userBackupsSession} />;
  const open = session.kind === "open";
  return (
    <CommandsProvider key={session.key}>
      <WorkspaceShell session={session} installation={{ token, userBackupsSession }} account={null} who={t(open ? "shell.session.open" : "shell.session.installation")} onSignOut={open ? undefined : signOut} />
    </CommandsProvider>
  );
}

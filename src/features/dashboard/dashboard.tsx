"use client";

import { useEffect } from "react";

import { CommandsProvider } from "@/features/commands";
import { SignInScreen } from "@/features/shell/sign-in-screen";
import { WorkspaceShell } from "@/features/shell/workspace-shell";
import { useI18n } from "@/i18n/provider";
import { useInstallationSession } from "./use-installation-session";

/**
 * The dashboard of the installation's own credential, or of an installation in open mode. `retiredLink` says that the
 * address was a sign-in link of an earlier version, which the sign-in form explains; a session makes that pointless.
 */
export function Dashboard({ retiredLink, forgetRetiredLink }: { retiredLink: boolean; forgetRetiredLink: () => void }) {
  const { t } = useI18n();
  const { session, accessRequired, signIn, signOut } = useInstallationSession();
  useEffect(() => { if (retiredLink && session) forgetRetiredLink(); }, [forgetRetiredLink, retiredLink, session]);
  if (!session) return <SignInScreen required={accessRequired} retiredLink={retiredLink} onSubmit={signIn} />;
  const open = session.credential.kind === "open";
  return (
    <CommandsProvider key={session.key}>
      <WorkspaceShell session={session} who={t(open ? "shell.session.open" : "shell.session.installation")} onSignOut={open ? undefined : signOut} />
    </CommandsProvider>
  );
}

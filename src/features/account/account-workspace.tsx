"use client";

import { useState } from "react";

import { CommandsProvider } from "@/features/commands";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { WorkspaceSession } from "@/features/dashboard/workspace-session";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { WorkspaceShell } from "@/features/shell/workspace-shell";
import { useI18n } from "@/i18n/provider";
import type { SessionLostNotice } from "./session-lost-notice";
import type { AccountSession } from "./use-account-session";

/** The workspace reads and writes with the account's HttpOnly cookie alone. */
const ACCOUNT_CREDENTIAL: ProjectReadCredential = Object.freeze({ kind: "session" });

/**
 * The dashboard of one signed-in generation: mount it anew for the next one. Its callbacks belong to that generation, so
 * a late answer can neither end nor relabel a later one.
 */
export function AccountWorkspace({ session, generation, coordination, onSignOut, onSessionLost }: {
  session: AccountSession;
  generation: number;
  /** The tab's coordination session, begun when the cookie was proved; every request presents it. */
  coordination: TabCoordination;
  onSignOut: () => void;
  /** The session is gone; the optional key is a notice shown on the sign-in screen (e.g. a finished enrollment). */
  onSessionLost: (notice?: SessionLostNotice) => void;
}) {
  const { t, locale } = useI18n();
  const [workspaceSession] = useState<WorkspaceSession>(() => ({
    kind: "account", key: `account:${generation}`, credential: ACCOUNT_CREDENTIAL, described: null,
    coordination: () => coordination,
    end: reason => { if (reason === "signOut") onSignOut(); else onSessionLost(); },
  }));
  return (
    <CommandsProvider>
      <WorkspaceShell session={workspaceSession} installation={null}
        account={{ id: session.principal.id, onSessionLost, onReauthenticate: onSignOut }}
        who={t("account.sessionInfo", {
          kind: t("account.role.human"),
          method: t(`account.method.${session.authentication.method}`),
          expires: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(new Date(session.expiresAt)),
        })}
        onSignOut={onSignOut} />
    </CommandsProvider>
  );
}

"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/i18n/provider";
import { useTheme } from "@/features/dashboard/theme-toggle";
import { subscribeEvents } from "@/features/events/event-stream";
import { createChangeFeed, EVERYTHING_CHANGED, LiveChanges } from "@/features/events/live-changes";
import { everyProjectChanged, NO_KNOWLEDGE_CHANGE, projectsChanged } from "@/features/knowledge/knowledge-change";
import { KnowledgeDashboard } from "@/features/knowledge/knowledge-dashboard";
import { AccountAdministration } from "@/features/account-admin/account-administration";
import { ProjectRolesView } from "@/features/account-admin/project-roles";
import { Languages, LogOut, Moon, Sun } from "lucide-react";
import { AccountProjects } from "./account-projects";
import { AccountSecurity } from "./account-security";
import { AccountSystem } from "./account-system";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import type { AccountSession } from "./use-account-session";

type AccountTab = "projects" | "knowledge" | "accounts" | "roles" | "system" | "security";
const subscribeLocation = (listener: () => void) => { window.addEventListener("popstate", listener); return () => window.removeEventListener("popstate", listener); };
const accountTabSnapshot = (): AccountTab => {
  const view = new URLSearchParams(window.location.search).get("view");
  return view === "knowledge" || view === "accounts" || view === "roles" || view === "system" || view === "security" ? view : "projects";
};
/** The project of the Roles view (`rolesProject`), as typed in the URL; the view validates it before any request. */
const rolesProjectSnapshot = (): string | null => new URLSearchParams(window.location.search).get("rolesProject");
// Wait for the browser URL before mounting a privileged panel during hydration.
const serverAccountTabSnapshot = () => null;
/** Knowledge and Projects read and write with the account session's cookie alone: no bearer, no separate or scoped credential. */
const ACCOUNT_CREDENTIAL: ProjectReadCredential = Object.freeze({ kind: "session" });

/**
 * The one event stream of a signed-in session, on the same cookie as its reads. Its changes reach the mounted panels,
 * which read what they show again; Knowledge gets its own notification. Whenever the stream opens, or the session may no
 * longer read it, everything shown is read again. A refused session ends as it does for any read. It closes with the
 * session and with the dashboard.
 */
function useAccountEvents(sessionKey: string, onSessionLost: () => void) {
  const [changes] = useState(createChangeFeed);
  const [knowledgeChange, setKnowledgeChange] = useState(NO_KNOWLEDGE_CHANGE);
  useEffect(() => {
    const readEverything = () => {
      changes.publish(EVERYTHING_CHANGED);
      setKnowledgeChange(everyProjectChanged);
    };
    const stream = subscribeEvents({
      credential: ACCOUNT_CREDENTIAL,
      onChange(frame) {
        if (frame.type === "changed") changes.publish(frame);
        else setKnowledgeChange(current => projectsChanged(current, frame.projectIds));
      },
      onReady: readEverything,
      onDenied: readEverything,
      // The panels' own reads say what fails, and their fallback polls go on.
      onLost: () => undefined,
      onUnauthorized: onSessionLost,
    });
    return () => stream.close();
  }, [changes, onSessionLost, sessionKey]);
  return { changes, knowledgeChange };
}

/**
 * Notice shown on the sign-in screen after the session ends: an enrollment, a self-disable or a recovery of one's own
 * password that ended every session, or a plain session loss.
 * Each key needs a tone in the sign-in form; only a confirmed effect is presented as a success.
 */
export type SessionLostNotice = "account.sessionLost" | "account.totpEnrolled" | "account.passkeyEnrolled" | "accountAdmin.selfDisabled"
  | "accountAdmin.selfDisableUncertain" | "accountAdmin.provider.selfRecovered" | "accountAdmin.provider.selfRecoverUncertain";

/**
 * The account-mode work area. Every right comes from the backend, and every
 * denial is shown as a current-authority answer, never inferred from the
 * principal kind or a role. Projects is a view of the shared project reads with
 * the shared project management dialog, which offers only the writes the
 * session's permissions allow; runtime, storage and Godot Web actions follow the same permissions. The tab holds one
 * event stream: a panel reads again what an event names, with a slow poll as the fallback, and mutations refresh their
 * own target.
 */
export function AccountDashboard({ session, coordination, onSignOut, onSessionLost }: {
  session: AccountSession;
  /** The tab's coordination session of this signed-in generation; the project reads present it. */
  coordination: TabCoordination;
  onSignOut: () => void;
  /** Session is gone; the optional key is a notice shown on the sign-in screen (e.g. a finished enrollment). */
  onSessionLost: (noticeKey?: SessionLostNotice) => void;
}) {
  const { t, locale, setLocale } = useI18n();
  const { dark, toggle: toggleTheme } = useTheme();
  // A lost login of Knowledge or Projects (its reads and its management dialog) ends this signed-in generation with the
  // plain session-lost notice; the root ignores a report from an earlier generation. Stable for the generation, so a
  // re-render changes no prop of either.
  const plainSessionLost = useCallback(() => onSessionLost(), [onSessionLost]);
  const { changes, knowledgeChange } = useAccountEvents(`${session.principal.id}:${session.expiresAt}`, plainSessionLost);
  const tab = useSyncExternalStore(subscribeLocation, accountTabSnapshot, serverAccountTabSnapshot);
  const rolesProject = useSyncExternalStore(subscribeLocation, rolesProjectSnapshot, serverAccountTabSnapshot);
  /** A tab change drops the Roles project; opening a project in the Roles view records it, so Back returns to the previous one. */
  const navigate = (next: AccountTab, project?: string) => {
    const url = new URL(window.location.href);
    if (next === "projects") url.searchParams.delete("view");
    else url.searchParams.set("view", next);
    if (next === "roles" && project !== undefined) url.searchParams.set("rolesProject", project);
    else url.searchParams.delete("rolesProject");
    if (url.href === window.location.href) return;
    window.history.pushState(null, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  };

  return (
    <LiveChanges value={changes}>
    <div className="min-h-dvh">
      {/*
        Below lg the tabs take a full row under the title and the controls, and
        wrap inside a list that grows with them: the shared list's horizontal
        variant fixes its height, which a plain h-auto does not override, so
        wrapped tabs would spill over the controls. From lg everything shares
        one compact row.
      */}
      <header data-account-header className="sticky top-0 z-30 flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-background/95 px-3 py-1 backdrop-blur-xl sm:px-5">
        <h1 className="text-base font-semibold">Worktree Control</h1>
        <Tabs className="order-last w-full min-w-0 lg:order-none lg:w-auto" value={tab ?? "projects"} onValueChange={value => navigate(value as AccountTab)}>
          <TabsList aria-label={t("account.navigation")} className="min-h-10 w-full flex-wrap group-data-horizontal/tabs:h-auto sm:w-fit">
            <TabsTrigger className="min-h-9" value="projects">{t("account.tab.projects")}</TabsTrigger>
            <TabsTrigger className="min-h-9" value="knowledge">{t("knowledge.title")}</TabsTrigger>
            <TabsTrigger className="min-h-9" value="accounts">{t("account.tab.accounts")}</TabsTrigger>
            <TabsTrigger className="min-h-9" value="roles">{t("account.tab.roles")}</TabsTrigger>
            <TabsTrigger className="min-h-9" value="system">{t("account.tab.system")}</TabsTrigger>
            <TabsTrigger className="min-h-9" value="security">{t("account.tab.security")}</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <span className="hidden text-xs text-muted-foreground md:inline">
            {t("account.sessionInfo", {
              kind: t("account.role.human"),
              method: t(`account.method.${session.authentication.method}`),
              expires: new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(new Date(session.expiresAt)),
            })}
          </span>
          <Button variant="ghost" size="sm" aria-label={t("language.label")} onClick={() => setLocale(locale === "pl" ? "en" : "pl")}><Languages aria-hidden /></Button>
          <Button variant="ghost" size="sm" aria-label={dark ? t("theme.light") : t("theme.dark")} onClick={toggleTheme}>{dark ? <Sun aria-hidden /> : <Moon aria-hidden />}</Button>
          <Button variant="ghost" size="sm" onClick={onSignOut}><LogOut aria-hidden className="size-4" /><span className="max-[359px]:sr-only">{t("access.signOut")}</span></Button>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-3 py-5 sm:px-5">
        {tab === "projects" && (
          // Keyed like Knowledge: the reads and the management dialog belong to this account's session alone.
          <AccountProjects
            key={`${session.principal.id}:${session.expiresAt}`}
            credential={ACCOUNT_CREDENTIAL}
            coordination={coordination}
            onSessionLost={plainSessionLost}
          />
        )}
        {tab === "knowledge" && (
          // The tab's coordination handle of this generation, as the project reads present it; never a second one.
          <KnowledgeDashboard
            key={`${session.principal.id}:${session.expiresAt}`}
            credential={ACCOUNT_CREDENTIAL}
            coordination={coordination}
            access="account"
            change={knowledgeChange}
            onSessionLost={plainSessionLost}
          />
        )}
        {tab === "accounts" && (
          // Keyed by the signed-in account: another identity never sees this one's rows, notices or pending mutations.
          <AccountAdministration key={session.principal.id} currentAccountId={session.principal.id} onSessionLost={onSessionLost} onReauthenticate={onSignOut}
            onManageProject={projectId => navigate("roles", projectId)} />
        )}
        {tab === "roles" && (
          // Keyed by the signed-in account; the view keys each project's panel by its ID.
          <ProjectRolesView
            key={session.principal.id}
            currentAccountId={session.principal.id}
            projectId={rolesProject}
            onOpenProject={projectId => navigate("roles", projectId)}
            onSessionLost={() => onSessionLost()}
            onReauthenticate={onSignOut}
          />
        )}
        {tab === "system" && (
          <AccountSystem key={`${session.principal.id}:${session.expiresAt}`} credential={ACCOUNT_CREDENTIAL} coordination={coordination} onSessionLost={plainSessionLost} />
        )}
        {tab === "security" && <AccountSecurity onEnrollmentComplete={message => onSignOutAfterEnrollment(message)} onSessionLost={onSessionLost} />}
      </main>
    </div>
    </LiveChanges>
  );

  function onSignOutAfterEnrollment(message: "account.totpEnrolled" | "account.passkeyEnrolled") {
    // Selection ended every session of the account; sign-in is the only honest next step.
    onSessionLost(message);
  }
}

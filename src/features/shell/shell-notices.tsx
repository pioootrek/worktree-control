"use client";

import { AlertTriangle, ArrowRight, CheckCircle2, Info, RotateCcw, X } from "lucide-react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { refreshFailureHidesProjects } from "@/features/dashboard/use-dashboard";
import { useI18n } from "@/i18n/provider";
import { REFRESH_FAILURE_TEXT } from "./refresh-failure";
import type { Workspace } from "./use-workspace-actions";

/** What stays in sight above every view: an installation anyone can use, and an MCP server that does not run. */
export function ShellBanners({ open, workspace: { data } }: { open: boolean; workspace: Workspace }) {
  const { t } = useI18n();
  const className = "border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive sm:px-5";
  // Unknown until its first read answered: an unread state is not an unavailable one.
  const phase = data.mcp?.phase;
  return <>
    {open && <p className={className}>{t("access.openMode", { listen: data.listen ?? "—" })}</p>}
    {(phase === "stopped" || phase === "unknown") && <p className={className}>{t(`mcp.phase.${phase}`)}</p>}
  </>;
}

/** Why what is on the page is not current or not complete, and what went wrong. */
export function ShellAlerts({ workspace, ofProjects, removed, notFound, restoring, onBackups }: {
  workspace: Workspace;
  ofProjects: boolean;
  /** The name of the registration that was on screen until it was not listed any more. */
  removed: string | null;
  /** The address names a project that is not listed. */
  notFound: boolean;
  /** An accepted restore stops the controller: what cannot be read meanwhile is no failure. */
  restoring: boolean;
  /** Opens the backups with the way back; null while they are open. */
  onBackups: (() => void) | null;
}) {
  const { t } = useI18n();
  const { refreshFailure, error, loading, incompleteProjects } = workspace;
  return <>
    {restoring && onBackups && (
      <Alert role="status" data-restoring>
        <RotateCcw aria-hidden />
        <AlertTitle>{t("backups.restoring.title")}</AlertTitle>
        <AlertDescription className="grid justify-items-start gap-2"><span>{t("backups.restoring.what")}</span><Button type="button" variant="outline" size="sm" onClick={onBackups}>{t("backups.restoring.open")}<ArrowRight aria-hidden /></Button></AlertDescription>
      </Alert>
    )}
    {refreshFailure && !restoring && (
      // Fixed text per failure kind: whether projects are hidden or the last successful read stays, and how to retry.
      <Alert variant={refreshFailureHidesProjects(refreshFailure) ? "destructive" : "warning"} data-refresh-failure={refreshFailure}>
        <AlertTriangle aria-hidden />
        <AlertTitle>{t(refreshFailureHidesProjects(refreshFailure) ? "dashboard.refresh.hiddenTitle" : "dashboard.refresh.staleTitle")}</AlertTitle>
        <AlertDescription>{t(REFRESH_FAILURE_TEXT[refreshFailure])}</AlertDescription>
      </Alert>
    )}
    {error && (
      <Alert variant="destructive">
        <AlertTriangle aria-hidden />
        <AlertTitle>{t("dashboard.operationError")}</AlertTitle>
        <AlertDescription className="break-words">{error}</AlertDescription>
      </Alert>
    )}
    {ofProjects && removed !== null && (
      <Alert role="status" data-project-removed><Info aria-hidden /><AlertDescription className="break-words">{t("shell.projectRemoved", { name: removed })}</AlertDescription></Alert>
    )}
    {notFound && <Alert role="status" data-project-not-found><Info aria-hidden /><AlertDescription>{t("shell.projectNotFound")}</AlertDescription></Alert>}
    {ofProjects && !loading && incompleteProjects.length > 0 && (
      <Alert variant="warning" data-projects-incomplete>
        <AlertTriangle aria-hidden />
        <AlertTitle>{t("dashboard.incomplete.title")}</AlertTitle>
        <AlertDescription>{t("dashboard.incomplete.description", { projects: incompleteProjects.join(", ") })}</AlertDescription>
      </Alert>
    )}
  </>;
}

/** The outcome of the last operation. The region is always mounted, so that a new notice is announced. */
export function ShellNotice({ workspace: { error, notice, dismissNotice } }: { workspace: Workspace }) {
  const { t } = useI18n();
  return (
    <div role="status" aria-live="polite" aria-atomic="true" data-shell-notice className="fixed right-4 bottom-4 z-40 w-[calc(100%-2rem)] max-w-sm">
      {!error && notice && (
        <Alert variant="success" role="presentation" className="shadow-lg">
          <CheckCircle2 aria-hidden />
          <AlertDescription className="break-words">{notice}</AlertDescription>
          <AlertAction><Button type="button" variant="ghost" size="icon-sm" onClick={dismissNotice} aria-label={t("common.close")}><X aria-hidden /></Button></AlertAction>
        </Alert>
      )}
    </div>
  );
}

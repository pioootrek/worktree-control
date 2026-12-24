"use client";

import { ScrollText } from "lucide-react";
import type { ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Value } from "@/components/value";
import { formatAge } from "@/components/view-state";
import { commandText, launchPresetOf, withoutServer } from "@/features/configuration/configuration-model";
import { FailureAlert } from "@/features/runtime/failure-alert";
import { bytes } from "@/features/storage/resource-summary";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { claimPins, type RegistrationView } from "./registry-claims";
import { branchName, gitState, type WorktreeRowInsight } from "./worktree-row";
import { serverAddress } from "./worktree-server";

function Facts({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2 border-t pt-4">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">{children}</dl>
    </section>
  );
}

/** Wraps rather than shortens: this is the place that shows everything. */
function Fact({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return <div className="min-w-0"><dt className="text-xs text-muted-foreground">{label}</dt><dd className={cn("pt-0.5 wrap-anywhere", mono && "font-mono text-xs")}>{value}</dd></div>;
}

/** Every fact of one worktree, what went wrong first; the content of the details sheet. */
export function WorktreeDetails({ insight, view, now, onOpenLogs }: {
  insight: WorktreeRowInsight;
  view: RegistrationView;
  now: number;
  /** Left out where the session may not read the logs. */
  onOpenLogs?: () => void;
}) {
  const { t, locale } = useI18n();
  const { snapshot, worktree, failed } = insight;
  const { project, runtime, configuration } = snapshot;
  const noServer = withoutServer(snapshot);
  const located = runtime.worktreePath === worktree.path;
  const preset = launchPresetOf(snapshot);
  const command = !noServer && configuration ? commandText(configuration) : "";
  const address = located && runtime.phase === "running" ? serverAddress(snapshot, window.location.origin) : null;
  const merged = worktree.insights?.merged ?? null;
  const moment = (at: string | null) => {
    if (at === null) return t("overview.unknown");
    const time = new Date(at);
    return `${formatAge(locale, time.getTime(), now)} · ${time.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })}`;
  };
  const claim = !claimPins(view, worktree.path) ? "—"
    : view.relation === "other" ? t("overview.reserved")
      : [t("registration.rowOwn"), view.own && t("project.expires", { time: new Date(view.own.expiresAt).toLocaleTimeString(locale) })].filter(Boolean).join(" · ");

  return (
    <>
      <SheetHeader className="pr-12">
        <SheetTitle className="font-mono wrap-anywhere">{branchName(worktree)}</SheetTitle>
        <SheetDescription className="wrap-anywhere">{project.name}</SheetDescription>
      </SheetHeader>
      <div className="grid gap-4 px-4 pb-6">
        {failed && runtime.failure && <FailureAlert port={project.port} executable={configuration?.executable ?? null} failure={runtime.failure} />}
        {failed && onOpenLogs && <Button size="sm" variant="outline" className="justify-self-start" onClick={onOpenLogs}><ScrollText aria-hidden />{t("worktreeLayout.serverFailureLogs")}</Button>}
        <div className="grid min-w-0 gap-2">
          {worktree.branch !== null && <Value kind="branch" value={worktree.branch} />}
          <Value kind="path" value={worktree.path} />
          <Value kind="commit" value={worktree.head} />
          {address && <Value kind="url" value={address} />}
          {view.own && claimPins(view, worktree.path) && <Value kind="id" label={t("worktreeLayout.claimId")} value={view.own.claimId} />}
        </div>
        <Facts title={t("overview.server")}>
          <Fact label={t("project.runtimeState")} value={noServer ? t("project.noServer") : t(`phase.${located ? runtime.phase : "stopped"}`)} />
          <Fact label={t("project.port")} value={noServer ? t("project.unusedPort") : <span className="inline-flex items-center gap-1">{project.port}<CopyButton value={String(project.port)} label={t("copy.port")} /></span>} mono={!noServer} />
          <Fact label={t("project.protocol")} value={noServer || !configuration ? "—" : configuration.tlsMode === "off" ? "HTTP" : "HTTPS"} />
          <Fact label={t("project.preset")} value={preset === null ? t("overview.unknown") : t(`preset.${preset}`)} />
          <Fact label={t("project.started")} value={located && runtime.startedAt ? moment(runtime.startedAt) : "—"} />
          <Fact label={t("overview.lastLaunch")} value={moment(insight.lastLaunch)} />
          <Fact label={t("overview.claim")} value={claim} />
        </Facts>
        {command !== "" && (
          <div className="grid gap-1">
            <span className="text-xs text-muted-foreground">{t("worktreeLayout.command")}</span>
            <span className="flex items-start gap-1">
              <code className="min-w-0 grow rounded-md border bg-muted/50 px-2 py-1 font-mono text-xs wrap-anywhere">{command}</code>
              <CopyButton value={command} label={t("worktreeLayout.copyCommand")} />
            </span>
          </div>
        )}
        <Facts title={t("project.gitState")}>
          <Fact label={t("overview.changes")} value={t(gitState(worktree.dirty).text)} />
          <Fact label={t("overview.merge")} value={worktree.insights?.isDefaultBranch ? t("overview.defaultBranch")
            : merged === null ? t("overview.unknown") : merged ? t("overview.mergedInto", { branch: worktree.insights?.mergedInto ?? "?" }) : t("overview.filter.unmerged")} />
          <Fact label={t("overview.lastCommit")} value={moment(insight.lastCommit)} />
        </Facts>
        <Facts title={t("overview.disk")}>
          <Fact label={t("overview.size")} value={insight.bytes === null ? t("overview.unknown") : bytes(insight.bytes)} mono={insight.bytes !== null} />
          <Fact label={t("resourceView.measured")} value={insight.measurementStatus === "available" ? moment(insight.measuredAt)
            : [t(`resourceView.status.${insight.measurementStatus}`), insight.measuredAt && moment(insight.measuredAt)].filter(Boolean).join(" · ")} />
        </Facts>
      </div>
    </>
  );
}

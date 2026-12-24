"use client";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { registrationTarget, webExportFailureText } from "@/features/system/system-model";
import { systemFailureMessage, type SystemSession } from "@/features/system/system-session";
import type { GodotWebStatusDto } from "@/shared/contracts/system-results";
import { AlertTriangle, CheckCircle2, CircleDashed, ExternalLink, Eye, EyeOff, LoaderCircle, RefreshCw, XCircle } from "lucide-react";
import { useState } from "react";

function bytes(value: number) {
  const units = ["B", "KiB", "MiB", "GiB"];
  const unit = value > 0 ? Math.min(3, Math.floor(Math.log(value) / Math.log(1024))) : 0;
  return `${(value / 1024 ** unit).toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

type WebExportView = NonNullable<GodotWebStatusDto["export"]>;

const STATE_ICON: Record<WebExportView["state"], typeof CheckCircle2> = {
  stopped: CircleDashed, idle: CircleDashed, queued: LoaderCircle, building: LoaderCircle, ready: CheckCircle2, failed: XCircle,
};

/** Status and actions of the managed Godot Web export of one registration. */
export function WebExportPanel({ name, registrationId, mappingVersion, port, running, status, session, rebuildable = true, heading: Heading = "h3" }: {
  name: string;
  registrationId: string;
  mappingVersion: number | null;
  port: number;
  running: boolean;
  /** Null when no preview has run since the controller started. */
  status: WebExportView | null;
  session: SystemSession | null;
  /** A hint of `runtime:control`; without it no rebuild is offered. */
  rebuildable?: boolean;
  heading?: "h3" | "h5";
}) {
  const { t, locale } = useI18n();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = running ? status?.state ?? "idle" : "stopped";
  const Icon = STATE_ICON[state];
  const time = (value: string) => new Date(value).toLocaleString(locale === "pl" ? "pl-PL" : "en-US");
  const previewUrl = typeof window === "undefined" ? null : `${window.location.protocol === "https:" ? "http:" : window.location.protocol}//${window.location.hostname}:${port}/`;

  const rebuild = async () => {
    if (!session) return;
    setPending(true);
    setError(null);
    try {
      await session.write("godot_web.rebuild", registrationTarget(registrationId, mappingVersion),
        result => t(result.outcome === "requested" ? "webExport.rebuildRequested" : "webExport.rebuildCoalesced", { name }));
    } catch (cause) { setError(systemFailureMessage(cause, t("projectManage.failure.failed"))); }
    finally { setPending(false); }
  };

  return <section data-web-export className="mb-4 space-y-3 rounded-md border border-border bg-background/35 px-4 py-3" aria-labelledby={`web-export-${registrationId}`}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Heading id={`web-export-${registrationId}`} className="font-mono text-[10px] uppercase tracking-[0.16em] text-muted-foreground">{t("webExport.title")}</Heading>
        <Badge variant={state === "failed" ? "destructive" : state === "ready" ? "secondary" : "outline"} role="status" aria-live="polite">
          <Icon className={state === "queued" || state === "building" ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden />
          {t(`webExport.state.${state}`)}
        </Badge>
        {running && status ? <Badge variant="outline" className="text-muted-foreground">
          {status.watcher === "watching" ? <Eye aria-hidden /> : <EyeOff aria-hidden />}{t(`webExport.watcher.${status.watcher}`)}
        </Badge> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {running && previewUrl ? <Button asChild variant="outline" size="sm">
          <a href={previewUrl} target="_blank" rel="noopener noreferrer"><ExternalLink aria-hidden />{t("webExport.open")}</a>
        </Button> : null}
        {rebuildable ? <Button size="sm" variant="secondary" onClick={() => void rebuild()} disabled={!running || pending || !session} aria-describedby={!running ? `web-export-reason-${registrationId}` : undefined}>
          {pending ? <LoaderCircle className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}{t("webExport.rebuild")}
        </Button> : null}
      </div>
    </div>
    <div className="space-y-1 text-sm">
      {status?.current
        ? <p>{t("webExport.generation", { time: time(status.current.publishedAt), files: status.current.files, size: bytes(status.current.bytes) })}</p>
        : <p className="text-muted-foreground">{t("webExport.noGeneration")}</p>}
      {status?.current?.dirty ? <p className="text-xs text-warning-foreground">{t("webExport.dirtyGeneration")}</p> : null}
      {running && status?.currentStale ? <p className="text-xs text-muted-foreground">{t("webExport.stale")}</p> : null}
      {running && status?.pendingRebuild ? <p className="text-xs text-muted-foreground">{t("webExport.pending")}</p> : null}
      {!running ? <p id={`web-export-reason-${registrationId}`} className="text-xs text-muted-foreground">{t("project.noActiveServer")}</p> : null}
      <p className="text-xs text-muted-foreground">{t("webExport.notHmr")}</p>
    </div>
    {error ? <Alert variant="destructive" role="alert" className="py-2" data-web-export-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
    {status?.lastFailure ? <Alert variant="destructive" className="py-2">
      <AlertTriangle aria-hidden />
      <AlertTitle>{webExportFailureText(status.lastFailure.code, t)}</AlertTitle>
      <AlertDescription className="space-y-1">
        {status.current ? <p>{t("webExport.keptPrevious")}</p> : null}
        {/* Server detail stays untranslated, so it is shown as a technical line next to the run. */}
        <p className="break-words font-mono text-xs">{[status.lastFailure.runId ? t("webExport.run", { id: status.lastFailure.runId }) : null, status.lastFailure.message].filter(Boolean).join(" · ")}</p>
        {status.lastFailure.message === undefined ? <p>{t("webExport.messageHidden")}</p> : null}
      </AlertDescription>
    </Alert> : null}
  </section>;
}

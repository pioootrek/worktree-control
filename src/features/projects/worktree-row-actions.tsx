"use client";

import { useId, useRef, useState } from "react";
import { Clock, ExternalLink, Info, LoaderCircle, LockKeyhole, MoreHorizontal, Play, RefreshCw, RotateCcw, ScrollText, Square, UnlockKeyhole } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Metric } from "@/components/metric";
import { useI18n } from "@/i18n/provider";
import type { Worktree } from "@/shared/contracts";
import { launchPresetOf, withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { ForceReleaseDialog, ForceStopDialog } from "./confirm-dialog";
import type { ReserveAction, RuntimeAction } from "./registration-actions";
import { claimPins, type ForceTarget, type RegistrationView } from "./registry-claims";
import { useForceTarget } from "./use-force-target";

export interface WorktreeRowActionsProps {
  snapshot: ConfiguredSnapshot;
  worktree: Worktree;
  busy: boolean;
  pendingPath: string | null;
  /** The registry's view of the registration's claim; nothing of a claim comes from the snapshot. */
  view: RegistrationView;
  /** The session can send claim and runtime operations. */
  ready: boolean;
  onOperate: (operation: RuntimeAction, path: string) => void;
  /** `target` is the exact claim a forced release confirmed. */
  onReserve: (action: ReserveAction, path: string, target?: ForceTarget) => void;
  /** Reads the claim's detail (holder) before a confirmation shows it. */
  onLoadClaim: () => void;
  /** Reads, once, the exact claim a forced release would break; the session it was read under. */
  prepareForce: () => Promise<ForceTarget>;
  owner: unknown;
  onOpenLogs: () => void;
  details?: { size: string; measuredAt: string | null; lastLaunch: string; lastCommit: string; mergeUnknown: boolean };
}

export function WorktreeRowActions({ snapshot, worktree, busy, pendingPath, view, ready, onOperate, onReserve, onLoadClaim, prepareForce, owner, onOpenLogs, details }: WorktreeRowActionsProps) {
  const { t, locale } = useI18n();
  const [dialog, setDialog] = useState<"switch" | "details" | "release" | "forceStop" | null>(null);
  const targetDescriptionId = useId();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const dialogOrigin = useRef<HTMLButtonElement | null>(null);
  const { project, runtime, configuration } = snapshot;
  // Known to have no managed server; while the configuration is unknown the server actions stay and the controller decides.
  const noServer = withoutServer(snapshot);
  const preset = launchPresetOf(snapshot);
  const force = useForceTarget({ view, owner, prepareForce });
  // Only another session's claim blocks the server; the claim this session holds protects it from others.
  const heldByOther = view.relation === "other";
  const branch = worktree.branch ?? "detached HEAD";
  const located = runtime.worktreePath === worktree.path;
  const running = runtime.phase === "running";
  const transitioning = runtime.phase === "starting" || runtime.phase === "stopping";
  const progress = transitioning ? located : busy && pendingPath === worktree.path;
  const blocked = busy || heldByOther || !ready || worktree.prunable;
  const pinned = claimPins(view, worktree.path);
  const from = snapshot.worktrees.find((w) => w.path === runtime.worktreePath)?.branch ?? runtime.worktreePath ?? "—";
  // Opening needs the server's protocol, which only the configuration tells: while it is unknown nothing is guessed.
  const opening = running && located;
  const protocolUnknown = opening && configuration === null;
  const openServer = () => {
    if (!configuration) return;
    // Build a fresh origin: dashboard pairing query parameters must never be forwarded.
    const url = new URL(window.location.origin);
    url.protocol = configuration.tlsMode !== "off" ? "https:" : "http:";
    url.port = String(project.port);
    window.open(url.href, "_blank", "noopener,noreferrer");
  };
  const restoreDialogFocus = (event: Event) => {
    event.preventDefault();
    const origin = dialogOrigin.current;
    const fallback = menuTrigger.current;
    const target = origin?.isConnected && !origin.disabled ? origin
      : fallback?.isConnected && !fallback.disabled ? fallback
        : document.querySelector<HTMLInputElement>('[data-worktree-overview] input[type="search"]');
    target?.focus();
  };

  return <div className="flex flex-wrap items-center justify-end gap-1.5 max-md:justify-start">
    {!noServer && <Button size="sm" variant="outline" aria-describedby={targetDescriptionId} disabled={progress || (opening ? busy || protocolUnknown : blocked)}
      title={protocolUnknown ? t("row.openProtocolUnknown") : heldByOther ? t("row.reserved") : undefined}
      onClick={(event) => {
        if (opening) openServer();
        else if (running) { dialogOrigin.current = event.currentTarget; setDialog("switch"); }
        else onOperate("start", worktree.path);
      }}>
      {progress ? <><LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />{t("row.progress")}</>
        : opening ? <><ExternalLink aria-hidden />{t("row.open")}</>
          : running ? <><RefreshCw aria-hidden />{t("row.switch")}</>
            : <><Play aria-hidden />{t("row.start")}</>}
    </Button>}
    <span id={targetDescriptionId} className="sr-only">{t("worktreeLayout.actionTarget", { project: project.name, branch })}</span>
    {located && runtime.phase === "failed" ? <Button size="sm" variant="outline" aria-label={t("worktreeLayout.serverFailureLogsFor", { project: project.name, branch })} onClick={onOpenLogs}><ScrollText aria-hidden />{t("worktreeLayout.serverFailureLogs")}</Button> : null}
    {protocolUnknown ? <span className="text-xs text-muted-foreground">{t("row.openProtocolUnknown")}</span> : null}
    {heldByOther && !opening ? <span className="text-xs text-muted-foreground">{t("row.reserved")}</span> : null}
    {pinned && view.relation === "own" ? <span className="text-xs text-muted-foreground">{t("registration.rowOwn")}</span> : null}
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button ref={menuTrigger} variant="ghost" size="icon-sm" aria-label={t("worktreeLayout.moreForProject", { branch, project: project.name })}><MoreHorizontal aria-hidden /></Button></DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => { dialogOrigin.current = menuTrigger.current; setDialog("details"); }}><Info aria-hidden />{t("row.details")}</DropdownMenuItem>
        {!noServer && running && located ? <>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={blocked} onSelect={() => onOperate("restart", worktree.path)}><RotateCcw aria-hidden />{t("row.restart")}</DropdownMenuItem>
          <DropdownMenuItem disabled={blocked} onSelect={() => onOperate("stop", worktree.path)}><Square aria-hidden />{t("row.stop")}</DropdownMenuItem>
        </> : null}
        {/* Another session's claim blocks the actions above; a human may stop its server, which leaves the claim held. */}
        {!noServer && heldByOther && located && (running || transitioning) ? <>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy || !ready} onSelect={() => { dialogOrigin.current = menuTrigger.current; onLoadClaim(); setDialog("forceStop"); }}><Square aria-hidden />{t("registration.forceStop")}</DropdownMenuItem>
        </> : null}
        <DropdownMenuSeparator />
        {pinned && view.relation === "own" ? <>
          {/* An archived project's claim can only be released. */}
          {!view.archived && <DropdownMenuItem disabled={busy || !ready} onSelect={() => onReserve("renew", worktree.path)}><Clock aria-hidden />{t("registration.renew")}</DropdownMenuItem>}
          <DropdownMenuItem disabled={busy || !ready} onSelect={() => onReserve("release", worktree.path)}><UnlockKeyhole aria-hidden />{t("project.release")}</DropdownMenuItem>
        </> : pinned && heldByOther
          ? <DropdownMenuItem disabled={busy || !ready} onSelect={() => { dialogOrigin.current = menuTrigger.current; force.prepare(); setDialog("release"); }}><UnlockKeyhole aria-hidden />{t("project.forceRelease")}</DropdownMenuItem>
          : <DropdownMenuItem disabled={blocked || view.relation !== "none" || view.archived} onSelect={() => onReserve("acquire", worktree.path)}><LockKeyhole aria-hidden />{t("project.reserve")}</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
    <AlertDialog open={dialog === "switch"} onOpenChange={(open) => { if (!open) setDialog(null); }}>
      <AlertDialogContent onCloseAutoFocus={restoreDialogFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("row.switchTitle", { branch })}</AlertDialogTitle>
          <AlertDialogDescription className="break-all">{t("row.switchDescription", { from, to: branch, port: project.port })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={blocked || !running || located} onClick={() => onOperate("switch", worktree.path)}>{t("row.switch")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <ForceReleaseDialog open={dialog === "release"} onOpenChange={(open) => { if (!open) { setDialog(null); force.reset(); } }} target={force}
      name={`${project.name} · ${branch}`} disabled={busy || !ready || !pinned} onReload={force.prepare}
      onConfirm={() => { if (force.target) onReserve("force-release", worktree.path, force.target); }} onCloseAutoFocus={restoreDialogFocus} />
    <ForceStopDialog open={dialog === "forceStop"} onOpenChange={(open) => { if (!open) setDialog(null); }} holderKind={view.holderKind}
      name={`${project.name} · ${branch}`} disabled={busy || !ready || !located}
      onConfirm={() => onOperate("force-stop", worktree.path)} onCloseAutoFocus={restoreDialogFocus} />
    <Dialog open={dialog === "details"} onOpenChange={(open) => { if (!open) setDialog(null); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto" onCloseAutoFocus={restoreDialogFocus}>
        <DialogHeader><DialogTitle className="break-all">{branch}</DialogTitle><DialogDescription>{t("row.detailsDescription")}</DialogDescription></DialogHeader>
        <p className="break-all text-xs text-muted-foreground">{t("worktreeLayout.path")}: <span className="font-mono">{worktree.path}</span></p>
        <p className="break-all text-xs text-muted-foreground">{t("worktreeLayout.fullCommit")}: <span className="font-mono">{worktree.head}</span></p>
        <dl className="grid min-w-0 grid-cols-2 gap-4 text-sm">
          <Metric label={t("project.commit")} value={worktree.shortHead} mono />
          <Metric label={t("project.runtimeState")} value={noServer ? t("project.noServer") : located ? t(`phase.${runtime.phase}`) : t("phase.stopped")} />
          <Metric label={t("project.port")} value={noServer ? t("project.unusedPort") : String(project.port)} />
          <Metric label={t("project.protocol")} value={noServer || !configuration ? "—" : configuration.tlsMode === "off" ? "HTTP" : "HTTPS"} />
          <Metric label={t("project.preset")} value={preset === null ? t("overview.unknown") : t(`preset.${preset}`)} />
          <Metric label="PID" value={located && runtime.pid ? String(runtime.pid) : "—"} />
          <Metric label={t("project.started")} value={located && runtime.startedAt ? new Date(runtime.startedAt).toLocaleString(locale) : "—"} />
          {details ? <>
            <Metric label={t("overview.disk")} value={details.size} />
            <Metric label={t("overview.lastLaunch")} value={details.lastLaunch} />
            <Metric label={t("overview.lastCommit")} value={details.lastCommit} />
          </> : null}
        </dl>
        {details?.measuredAt ? <p className="text-xs text-muted-foreground">{t("worktreeLayout.measuredAt", { time: details.measuredAt })}</p> : null}
        {details?.mergeUnknown ? <p className="text-xs text-muted-foreground">{t("overview.mergeUnknown")}</p> : null}
        {!noServer && configuration && <p className="break-all font-mono text-xs">{configuration.executable} {configuration.args.join(" ")}</p>}
      </DialogContent>
    </Dialog>
  </div>;
}

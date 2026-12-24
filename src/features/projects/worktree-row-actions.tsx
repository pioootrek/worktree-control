"use client";

import { Fragment, useId, useRef, useState, type ReactNode } from "react";
import { Clock, ExternalLink, Info, LoaderCircle, LockKeyhole, MoreHorizontal, Play, RefreshCw, RotateCcw, ScrollText, Square, UnlockKeyhole } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Metric } from "@/components/metric";
import { useI18n } from "@/i18n/provider";
import type { DiscoveredWorktree } from "@/shared/contracts/operations";
import { launchPresetOf, withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { ForceReleaseDialog, ForceStopDialog } from "./confirm-dialog";
import type { ReserveAction, RuntimeAction } from "./registration-actions";
import { claimPins, type ForceTarget, type RegistrationView } from "./registry-claims";
import { useForceTarget } from "./use-force-target";
import { worktreeActions, type WorktreeAction, type WorktreeActionId } from "./worktree-actions";

/** The registry's view of the registration's claim, with what the session may do to the registration. */
export type WorktreeRowView = RegistrationView & { access: Pick<SessionAccess, "project"> };

const ICONS: Record<WorktreeActionId, ReactNode> = {
  open: <ExternalLink aria-hidden />, start: <Play aria-hidden />, switch: <RefreshCw aria-hidden />, restart: <RotateCcw aria-hidden />,
  stop: <Square aria-hidden />, "force-stop": <Square aria-hidden />, acquire: <LockKeyhole aria-hidden />, renew: <Clock aria-hidden />,
  release: <UnlockKeyhole aria-hidden />, "force-release": <UnlockKeyhole aria-hidden />,
};
/** What the menu holds beside the row's own button. */
const SERVER_MENU: readonly WorktreeActionId[] = ["restart", "stop", "force-stop"];
const CLAIM_MENU: readonly WorktreeActionId[] = ["renew", "release", "force-release", "acquire"];

export interface WorktreeRowActionsProps {
  snapshot: ConfiguredSnapshot;
  worktree: DiscoveredWorktree;
  busy: boolean;
  pendingPath: string | null;
  /** Nothing of a claim comes from the snapshot. */
  view: WorktreeRowView;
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
  const [dialog, setDialog] = useState<"switch" | "restart" | "stop" | "details" | "release" | "forceStop" | null>(null);
  const targetDescriptionId = useId();
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const dialogOrigin = useRef<HTMLButtonElement | null>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const { project, runtime, configuration } = snapshot;
  // Known to have no managed server; while the configuration is unknown the server actions stay and the controller decides.
  const noServer = withoutServer(snapshot);
  const preset = launchPresetOf(snapshot);
  const force = useForceTarget({ view, owner, prepareForce });
  const heldByOther = view.relation === "other";
  const branch = worktree.branch ?? "detached HEAD";
  const located = runtime.worktreePath === worktree.path;
  const running = runtime.phase === "running";
  const transitioning = runtime.phase === "starting" || runtime.phase === "stopping";
  const progress = transitioning ? located : busy && pendingPath === worktree.path;
  const actions = worktreeActions({ snapshot, worktree, view, access: view.access, busy, ready });
  const actionOf = (id: WorktreeActionId) => actions.find(action => action.id === id);
  const primary = actionOf("open") ?? actionOf("switch") ?? actionOf("start");
  /** Whether an open confirmation may still be sent: the row may have changed under it. */
  const sendable = (id: WorktreeActionId) => actionOf(id)?.disabled === false;
  const pinned = claimPins(view, worktree.path);
  const from = snapshot.worktrees.find((w) => w.path === runtime.worktreePath)?.branch ?? runtime.worktreePath ?? "—";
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
  const run = ({ id }: WorktreeAction, origin: HTMLButtonElement | null) => {
    dialogOrigin.current = origin;
    switch (id) {
      case "open": openServer(); break;
      case "start": onOperate("start", worktree.path); break;
      case "switch": case "restart": case "stop": setDialog(id); break;
      case "force-stop": onLoadClaim(); setDialog("forceStop"); break;
      case "force-release": force.prepare(); setDialog("release"); break;
      case "acquire": case "renew": case "release": onReserve(id, worktree.path); break;
    }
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
    {primary && <Button size="sm" variant="outline" aria-describedby={targetDescriptionId} disabled={progress || primary.disabled}
      title={primary.reason ? t(primary.reason) : undefined} onClick={(event) => run(primary, event.currentTarget)}>
      {progress ? <><LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />{t("row.progress")}</> : <>{ICONS[primary.id]}{t(primary.title)}</>}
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
        {[SERVER_MENU, CLAIM_MENU].map(ids => actions.filter(({ id }) => ids.includes(id))).filter(group => group.length > 0).map(group => <Fragment key={group[0].id}>
          <DropdownMenuSeparator />
          {group.map(action => <DropdownMenuItem key={action.id} disabled={action.disabled} onSelect={() => run(action, menuTrigger.current)}>{ICONS[action.id]}{t(action.title)}</DropdownMenuItem>)}
        </Fragment>)}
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
          <AlertDialogAction disabled={!sendable("switch")} onClick={() => onOperate("switch", worktree.path)}>{t("row.switch")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    {/* Enter confirms a restart; a stop starts on Cancel, so it needs a deliberate second step. */}
    {(["restart", "stop"] as const).map(id => <AlertDialog key={id} open={dialog === id} onOpenChange={(open) => { if (!open) setDialog(null); }}>
      <AlertDialogContent onCloseAutoFocus={restoreDialogFocus}
        onOpenAutoFocus={id === "restart" ? (event) => { event.preventDefault(); confirmButton.current?.focus(); } : undefined}>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(`row.${id}`)}</AlertDialogTitle>
          <AlertDialogDescription className="break-words">{t(`accountControls.confirm.${id}`, { name: `${project.name} · ${branch}` })}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction ref={id === "restart" ? confirmButton : undefined} disabled={!sendable(id)} onClick={() => onOperate(id, worktree.path)}>{t(`row.${id}`)}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>)}
    <ForceReleaseDialog open={dialog === "release"} onOpenChange={(open) => { if (!open) { setDialog(null); force.reset(); } }} target={force}
      name={`${project.name} · ${branch}`} disabled={!sendable("force-release")} onReload={force.prepare}
      onConfirm={() => { if (force.target) onReserve("force-release", worktree.path, force.target); }} onCloseAutoFocus={restoreDialogFocus} />
    <ForceStopDialog open={dialog === "forceStop"} onOpenChange={(open) => { if (!open) setDialog(null); }} holderKind={view.holderKind}
      name={`${project.name} · ${branch}`} disabled={!sendable("force-stop")}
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

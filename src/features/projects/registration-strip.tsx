"use client";

import { Clock, ExternalLink, LockKeyhole, LockKeyholeOpen, Play, RotateCcw, ScrollText, Square, UnlockKeyhole, type LucideIcon } from "lucide-react";
import { type FocusEvent as ReactFocusEvent, useEffect, useRef } from "react";

import { CopyButton } from "@/components/copy-button";
import { PortValue } from "@/components/port-value";
import { Button } from "@/components/ui/button";
import { Value } from "@/components/value";
import { withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { FailureAlert } from "@/features/runtime/failure-alert";
import { RuntimeBadge } from "@/features/runtime/runtime-badge";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { RegistrationControls } from "./use-registration-actions";
import { useWorktreeActionHost, worktreeName } from "./worktree-action-host";
import type { WorktreeActionId } from "./worktree-actions";
import { serverAddress } from "./worktree-server";

const SERVER_ACTIONS: Partial<Record<WorktreeActionId, LucideIcon>> = { open: ExternalLink, start: Play, restart: RotateCcw, stop: Square, "force-stop": Square };
const CLAIM_ACTIONS: Partial<Record<WorktreeActionId, LucideIcon>> = { renew: Clock, release: UnlockKeyhole, "force-release": UnlockKeyhole };
const FREE_ACTIONS: Partial<Record<WorktreeActionId, LucideIcon>> = { acquire: LockKeyhole };
const PART = "flex min-h-11 min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-1.5";

/** The server and the claim of one registration, without a scan of its worktrees. A tree both share is named once. */
export function RegistrationStrip({ snapshot, controls, onOpenLogs }: {
  snapshot: ConfiguredSnapshot;
  controls: RegistrationControls;
  /** Left out where the session may not read logs. */
  onOpenLogs?: () => void;
}) {
  const { locale, t } = useI18n();
  const { project, runtime, configuration } = snapshot;
  const { view } = controls;
  const { stripRef, onFocus, onBlur } = useFocusKept();
  const pin = view.relation === "none" ? null : view.claimWorktreePath;
  /** The tree the server uses, or the one a start would use. */
  const serverPath = runtime.worktreePath ?? pin ?? project.selectedWorktreePath;
  /** The list names a claim without its holder or tree when its detail was not read. */
  const unread = view.relation !== "none" && (view.holderKind === null || pin === null || (view.relation === "own" && view.own === null));
  const noServer = withoutServer(snapshot);
  /** The server's part names the tree the claim is for, so both read as one row and share a line where they fit. */
  const claimNamed = !noServer && pin !== null && pin === serverPath;
  const together = view.relation === "none" || claimNamed || noServer;
  const url = runtime.phase === "running" && !noServer ? serverAddress(snapshot, window.location.origin) : null;

  return (
    <section ref={stripRef} onFocus={onFocus} onBlur={onBlur} tabIndex={-1} aria-label={t("strip.label", { name: project.name })} data-registration-strip={project.id}
      className="@container min-w-0 divide-y rounded-lg border text-sm outline-none focus-visible:border-ring">
      <div className={together ? "flex min-w-0 flex-wrap" : "min-w-0 divide-y"}>
        <div className={cn(PART, together && "grow-999")} data-strip-server>
          <RuntimeBadge phase={runtime.phase} noServer={noServer} />
          {!noServer && (serverPath ? <TreeValue snapshot={snapshot} path={serverPath} /> : <span className="text-muted-foreground">{t("strip.noTarget")}</span>)}
          {url
            ? <span className="flex min-w-0 items-center gap-1 font-mono text-xs"><span className="min-w-0 truncate">{url}</span><CopyButton value={url} label={t("copy.url")} /></span>
            : !noServer && <PortValue port={project.port} className="text-muted-foreground" />}
          <StripActions snapshot={snapshot} path={serverPath} icons={SERVER_ACTIONS} />
        </div>
        <div className={cn(PART, together && "grow @max-3xl:min-h-0 @max-3xl:pt-0")} data-claim={view.relation === "none" ? undefined : view.relation}>
          {view.relation === "none" ? (
            <span className="flex items-center gap-1.5 text-muted-foreground"><LockKeyholeOpen className="size-3.5" aria-hidden />{t("strip.unclaimed")}</span>
          ) : <>
            <span className="flex items-center gap-1.5"><LockKeyhole className="size-3.5" aria-hidden />{t(view.relation === "own" ? "strip.claimOwn" : "strip.claimOther")}</span>
            {pin ? !claimNamed && <TreeValue snapshot={snapshot} path={pin} /> : <span className="text-xs text-muted-foreground">{t("registration.pinUnknown")}</span>}
            {/* Beside "by this tab" the holder is no news to the eye. */}
            {view.holderKind && <span className={view.relation === "own" ? "sr-only" : "text-xs text-muted-foreground"}>{t("registration.heldBy", { holder: t(`registration.holder.${view.holderKind}`) })}</span>}
            {view.own && <span className="text-xs text-muted-foreground tabular-nums">{t("project.expires", { time: new Date(view.own.expiresAt).toLocaleTimeString(locale === "pl" ? "pl-PL" : "en-US", { hour: "numeric", minute: "2-digit" }) })}</span>}
            {unread && <Button variant="ghost" size="xs" onClick={() => void controls.load()}>{t("strip.readClaim")}</Button>}
          </>}
          <StripActions snapshot={snapshot} path={pin ?? serverPath} icons={view.relation === "none" ? FREE_ACTIONS : CLAIM_ACTIONS} />
        </div>
      </div>
      {runtime.failure && (
        <div className="grid gap-2 p-3">
          <FailureAlert port={project.port} executable={configuration?.executable ?? null} failure={runtime.failure} />
          {onOpenLogs && <Button variant="outline" size="sm" className="w-fit" onClick={onOpenLogs}><ScrollText aria-hidden />{t("strip.logs")}</Button>}
        </div>
      )}
    </section>
  );
}

function TreeValue({ snapshot, path }: { snapshot: ConfiguredSnapshot; path: string }) {
  const branch = snapshot.worktrees.find(worktree => worktree.path === path)?.branch;
  return <Value kind={branch ? "branch" : "path"} value={branch ?? path} hideLabel className="@max-3xl:flex-1 @max-3xl:basis-32" />;
}

function StripActions({ snapshot, path, icons }: { snapshot: ConfiguredSnapshot; path: string | null; icons: Partial<Record<WorktreeActionId, LucideIcon>> }) {
  const { t } = useI18n();
  const host = useWorktreeActionHost();
  if (path === null) return null;
  const target = { registrationId: snapshot.project.id, path };
  const actions = host.actionsOf(target);
  const reason = actions.find(action => icons[action.id] && action.reason)?.reason;
  return (
    <div className="ml-auto flex flex-wrap items-center justify-end gap-1.5 @max-3xl:gap-1">
      {reason && <span className="text-xs text-muted-foreground">{t(reason)}</span>}
      {actions.map(({ id, title, disabled }) => {
        const Icon = icons[id];
        return Icon && (
          <Button key={id} variant="outline" size="sm" className="@max-3xl:px-2" disabled={disabled} aria-label={t("strip.actionFor", { action: t(title), branch: worktreeName(snapshot, path) })}
            onClick={event => host.run(id, target, event.currentTarget)}>
            <Icon aria-hidden className="@max-xs:hidden" />{t(title)}
          </Button>
        );
      })}
    </div>
  );
}

/** Keeps focus in the strip when the button that had it is disabled or replaced by what its own action changed. */
function useFocusKept() {
  const stripRef = useRef<HTMLElement>(null);
  const last = useRef<Element | null>(null);
  useEffect(() => {
    const button = last.current;
    if (!button || (button.isConnected && !button.matches(":disabled"))) return;
    const focused = document.activeElement;
    last.current = null;
    if (!focused || focused === document.body || focused === button) stripRef.current?.focus({ preventScroll: true });
  });
  return {
    stripRef,
    onFocus: (event: ReactFocusEvent) => { last.current = event.target; },
    onBlur: (event: ReactFocusEvent) => { if (event.target.isConnected && !event.target.matches(":disabled")) last.current = null; },
  };
}

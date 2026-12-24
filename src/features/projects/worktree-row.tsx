"use client";

import { Check, CircleHelp, Clock3, GitCommitHorizontal, GitMerge, LockKeyhole, PencilLine, Star, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { TableCell, TableRow } from "@/components/ui/table";
import { formatAge } from "@/components/view-state";
import { withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { RuntimeBadge } from "@/features/runtime/runtime-badge";
import { bytes } from "@/features/storage/resource-summary";
import { useI18n } from "@/i18n/provider";
import { writeClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { claimPins, type RegistrationView } from "./registry-claims";
import { isReserve, useWorktreeActionHost } from "./worktree-action-host";
import type { WorktreeInsight } from "./worktree-insights";
import { WorktreeRowActions } from "./worktree-row-actions";
import { ACTION_KEYS, COPY_KEYS, hasModifier } from "./worktree-row-keys";

export type WorktreeRowInsight = WorktreeInsight<ConfiguredSnapshot>;

export const branchName = ({ branch }: WorktreeRowInsight["worktree"]) => branch ?? "detached HEAD";
export const rowKey = ({ snapshot, worktree }: WorktreeRowInsight) => JSON.stringify([snapshot.project.id, worktree.path]);

/** Below 48rem of the list's own width a worktree takes two lines instead of columns; from 64rem the last launch has room. */
const LAUNCHED = "hidden @5xl:table-cell";
const FACT = "@max-3xl:order-3 @max-3xl:p-0";

/** Keeps the end of a path readable, which is where worktrees differ. */
function ShortPath({ path }: { path: string }) {
  const slash = path.lastIndexOf("/");
  const [head, tail] = slash < 3 ? [path, ""] : [path.slice(0, slash), path.slice(slash)];
  return (
    <span title={path} className="flex min-w-0 font-mono text-xs text-muted-foreground">
      <span className={cn("truncate whitespace-pre", tail && "min-w-[2ch]")}>{head}</span>
      {tail && <span className="max-w-[calc(100%-2ch)] shrink-0 truncate whitespace-pre">{tail}</span>}
    </span>
  );
}

function Age({ at, now }: { at: string | null; now: number }) {
  const { t, locale } = useI18n();
  if (at === null) return <><span aria-hidden>—</span><span className="sr-only">{t("overview.unknown")}</span></>;
  const time = new Date(at);
  return <time dateTime={at} title={time.toLocaleString(locale)}>{formatAge(locale, time.getTime(), now)}</time>;
}

const GIT_STATE = {
  clean: { icon: Check, text: "project.clean", className: "text-muted-foreground" },
  dirty: { icon: PencilLine, text: "project.dirty", className: "text-warning-foreground" },
  unknown: { icon: CircleHelp, text: "project.dirtyUnknown", className: "text-muted-foreground" },
} as const;

export const gitState = (dirty: boolean | null) => GIT_STATE[dirty === null ? "unknown" : dirty ? "dirty" : "clean"];

export function WorktreeRow({ insight, view, aggregate, now, tabbable, lettersFree, onFocus, onDetails, onOpenLogs }: {
  insight: WorktreeRowInsight;
  /** The registry's view of the registration's claim: nothing of a claim comes from the snapshot. */
  view: RegistrationView;
  aggregate: boolean;
  now: number;
  /** One row of the list is a tab stop; the arrows reach the others. */
  tabbable: boolean;
  /** Whether the letter being pressed is the list's own. */
  lettersFree: () => boolean;
  onFocus: () => void;
  /** Opens the details; the focus returns to `origin`. */
  onDetails: (origin: HTMLElement | null) => void;
  /** Left out where the session may not read the logs. */
  onOpenLogs?: () => void;
}) {
  const { t } = useI18n();
  const { snapshot, worktree, running, failed } = insight;
  const { project, runtime } = snapshot;
  const host = useWorktreeActionHost();
  const [copied, setCopied] = useState(0);
  const menuTrigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (copied === 0) return;
    const timer = window.setTimeout(() => setCopied(0), 2_000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const branch = branchName(worktree);
  const located = runtime.worktreePath === worktree.path;
  const transitioning = runtime.phase === "starting" || runtime.phase === "stopping";
  const target = { registrationId: project.id, path: worktree.path };
  const pending = host.pendingOf(project.id);
  const progress = transitioning ? located : pending !== null && pending.path === worktree.path && !isReserve(pending.id);
  const actions = host.actionsOf(target);
  const pinned = claimPins(view, worktree.path);
  const protocolUnknown = actions.some(({ id, reason }) => id === "open" && reason === "row.openProtocolUnknown");
  const git = gitState(worktree.dirty);
  const GitIcon = git.icon;

  const copy = async (what: "branch" | "path", pressed: HTMLElement | null) => {
    if (await writeClipboard(what === "branch" ? branch : worktree.path)) setCopied(count => count + 1);
    // Without a usable clipboard the details offer the text to copy by hand.
    else onDetails(pressed);
  };

  // The row's menu lives elsewhere in the document, but its events arrive here as well.
  const own = (event: KeyboardEvent<HTMLElement> | MouseEvent<HTMLElement>) => event.target instanceof Element && event.currentTarget.contains(event.target);
  const onKeyDown = (event: KeyboardEvent<HTMLTableRowElement>) => {
    if (event.defaultPrevented || event.repeat || hasModifier(event) || !own(event)) return;
    const row = event.currentTarget;
    if (event.key === "Enter") {
      // On a button of the row it presses the button.
      if (event.target !== row) return;
      event.preventDefault();
      onDetails(row);
      return;
    }
    if (!lettersFree()) return;
    const key = event.key.toLowerCase();
    const what = key === COPY_KEYS.path ? "path" : key === COPY_KEYS.branch && worktree.branch !== null ? "branch" : null;
    const action = actions.find(({ id }) => ACTION_KEYS[id] === key);
    if (what === null && !action) return;
    event.preventDefault();
    if (what) void copy(what, row);
    else if (action) host.run(action.id, target, row);
  };
  const onClick = (event: MouseEvent<HTMLTableRowElement>) => {
    if (!own(event) || (event.target as Element).closest("[data-row-actions]") || window.getSelection()?.isCollapsed === false) return;
    onDetails(event.currentTarget);
  };

  return (
    <TableRow data-worktree-row={rowKey(insight)} tabIndex={tabbable ? 0 : -1} onFocus={onFocus} onKeyDown={onKeyDown} onClick={onClick}
      className={cn(
        "cursor-pointer scroll-mt-28 scroll-mb-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset motion-reduce:transition-none",
        "@max-3xl:flex @max-3xl:flex-wrap @max-3xl:items-center @max-3xl:gap-x-3 @max-3xl:gap-y-0.5 @max-3xl:px-3 @max-3xl:py-2",
        // The buttons end the first line of a phone's row, and the facts share the second.
        "@max-3xl:after:order-2 @max-3xl:after:w-full @max-3xl:after:content-['']",
        running && "bg-primary/[0.04] shadow-[inset_2px_0_0_var(--primary)]",
      )}>
      <TableCell className="min-w-0 py-1.5 whitespace-normal @max-3xl:order-1 @max-3xl:flex-1 @max-3xl:p-0">
        {aggregate && <span className="sr-only">{t("aggregate.project")}: {project.name}. </span>}
        {/* Beside a phone's button a long badge wraps instead of running under it. */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 @max-3xl:*:data-[slot=badge]:h-auto @max-3xl:*:data-[slot=badge]:min-h-5 @max-3xl:*:data-[slot=badge]:shrink @max-3xl:*:data-[slot=badge]:whitespace-normal @3xl:flex-nowrap">
          <span className="min-w-0 font-mono text-[0.8rem] font-medium wrap-anywhere @3xl:truncate" title={branch}>
            <span className="sr-only">{t("project.branch")}: </span>{branch}
          </span>
          {pinned && (view.relation === "own"
            ? <Badge variant="outline" className="border-primary/40 text-primary"><LockKeyhole aria-hidden />{t("registration.rowOwn")}</Badge>
            : <Badge variant="outline"><LockKeyhole aria-hidden />{t("overview.reserved")}</Badge>)}
          {worktree.locked && <Badge variant="outline"><LockKeyhole aria-hidden />{t("row.gitLocked")}</Badge>}
          {worktree.prunable && <Badge variant="outline" className="text-warning-foreground"><TriangleAlert aria-hidden />{t("row.missing")}</Badge>}
          {worktree.insights?.isDefaultBranch
            ? <Badge variant="secondary"><Star aria-hidden />{t("overview.defaultBranch")}</Badge>
            : insight.merged && <Badge variant="secondary" title={t("overview.mergedInto", { branch: worktree.insights?.mergedInto ?? "?" })}><GitMerge aria-hidden />{t("overview.filter.merged")}</Badge>}
          {insight.inactive && <Badge variant="outline"><Clock3 aria-hidden />{t("overview.filter.inactive")}</Badge>}
          <span className="min-w-24 flex-1 basis-0 @max-3xl:hidden"><ShortPath path={worktree.path} /></span>
          <span aria-live="polite" className="text-xs text-success-foreground">{copied > 0 ? t("copy.done") : null}</span>
        </div>
        {protocolUnknown && <p className="text-xs text-pretty text-muted-foreground">{t("row.openProtocolUnknown")}</p>}
      </TableCell>
      <TableCell className={cn("py-1.5", FACT)}><RuntimeBadge phase={located ? runtime.phase : "stopped"} noServer={withoutServer(snapshot)} /></TableCell>
      <TableCell className={cn("py-1.5", FACT)}>
        <span className={cn("flex items-center gap-1 text-xs", git.className)}><GitIcon aria-hidden className="size-3.5 shrink-0" />{t(git.text)}</span>
      </TableCell>
      <TableCell className={cn("py-1.5 text-xs text-muted-foreground", FACT)}>
        <span className="flex items-center gap-1"><GitCommitHorizontal aria-hidden className="size-3.5 shrink-0 @3xl:hidden" /><Age at={insight.lastCommit} now={now} /></span>
      </TableCell>
      <TableCell className={cn("py-1.5 text-xs text-muted-foreground", LAUNCHED)}><Age at={insight.lastLaunch} now={now} /></TableCell>
      <TableCell className={cn("py-1.5 text-right font-mono text-xs text-muted-foreground tabular-nums", FACT, insight.bytes === null && "@max-3xl:hidden")}
        title={insight.bytes === null ? t(`resourceView.status.${insight.measurementStatus === "available" ? "unmeasured" : insight.measurementStatus}`) : undefined}>
        {bytes(insight.bytes)}
      </TableCell>
      <TableCell className="py-1.5 @max-3xl:order-1 @max-3xl:p-0">
        <WorktreeRowActions project={project.name} branch={branch} actions={actions} progress={progress} failed={failed} copyBranch={worktree.branch !== null}
          menuTriggerRef={menuTrigger} onRun={({ id }, origin) => host.run(id, target, origin ?? menuTrigger.current)}
          onOpenLogs={onOpenLogs} onDetails={() => onDetails(menuTrigger.current)} onCopy={what => void copy(what, menuTrigger.current)} />
      </TableCell>
    </TableRow>
  );
}

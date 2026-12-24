"use client";

import { Clock, Copy, ExternalLink, FolderOpen, Info, LoaderCircle, LockKeyhole, MoreHorizontal, Play, RefreshCw, RotateCcw, ScrollText, Square, UnlockKeyhole } from "lucide-react";
import { Fragment, type ReactNode, type Ref, useId } from "react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ShortcutKeys } from "@/features/commands";
import { useSingleKeysEnabled } from "@/features/commands/shortcut-setting";
import { useI18n } from "@/i18n/provider";
import type { WorktreeAction, WorktreeActionId } from "./worktree-actions";
import { ACTION_KEYS, COPY_KEYS } from "./worktree-row-keys";

const ICONS: Record<WorktreeActionId, ReactNode> = {
  open: <ExternalLink aria-hidden />, start: <Play aria-hidden />, switch: <RefreshCw aria-hidden />, restart: <RotateCcw aria-hidden />,
  stop: <Square aria-hidden />, "force-stop": <Square aria-hidden />, acquire: <LockKeyhole aria-hidden />, renew: <Clock aria-hidden />,
  release: <UnlockKeyhole aria-hidden />, "force-release": <UnlockKeyhole aria-hidden />,
};
const SERVER_MENU: readonly WorktreeActionId[] = ["open", "switch", "start", "restart", "stop", "force-stop"];
const CLAIM_MENU: readonly WorktreeActionId[] = ["renew", "release", "force-release", "acquire"];

/** The buttons of one worktree: its main action, the logs of a failed server, and the menu with everything else. */
export function WorktreeRowActions({ project, branch, actions, progress, failed, copyBranch, menuTriggerRef, onRun, onOpenLogs, onDetails, onCopy }: {
  project: string;
  branch: string;
  actions: readonly WorktreeAction[];
  /** The server of this worktree is changing its state. */
  progress: boolean;
  failed: boolean;
  /** A detached worktree has no branch to copy. */
  copyBranch: boolean;
  menuTriggerRef: Ref<HTMLButtonElement>;
  /** `origin` is null for the menu, whose items are gone once chosen. */
  onRun: (action: WorktreeAction, origin: HTMLElement | null) => void;
  /** Left out where the session may not read the logs. */
  onOpenLogs?: () => void;
  onDetails: () => void;
  onCopy: (what: "branch" | "path") => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const singleKeys = useSingleKeysEnabled();
  const primary = actions.find(action => action.id === "open" || action.id === "switch" || action.id === "start");
  const reason = primary?.reason ? t(primary.reason) : undefined;
  const groups = [SERVER_MENU, CLAIM_MENU].map(ids => actions.filter(action => ids.includes(action.id))).filter(group => group.length > 0);
  const failureLogs = t("worktreeLayout.serverFailureLogsFor", { project, branch });
  /** A reason shows once, under the first action it holds back. */
  const explains = (action: WorktreeAction) => groups.flat().find(item => item.reason === action.reason) === action;
  // Hidden from the item's name, which stays the action alone.
  const keys = (shortcut: string | undefined) => singleKeys && shortcut
    ? <DropdownMenuShortcut aria-hidden className="tracking-normal"><ShortcutKeys shortcut={shortcut} /></DropdownMenuShortcut> : null;

  return (
    <div data-row-actions className="flex items-center justify-end gap-1">
      {primary && (
        // A disabled button takes no pointer, so its reason also shows on the place it fills.
        <span className="flex" title={reason}>
          <Button size="sm" variant="outline" disabled={progress || primary.disabled} title={reason}
            aria-describedby={`${id}-target`} onClick={event => onRun(primary, event.currentTarget)}>
            {progress
              ? <><LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />{t("row.progress")}</>
              : <>{ICONS[primary.id]}{t(primary.title)}</>}
          </Button>
        </span>
      )}
      <span id={`${id}-target`} className="sr-only">{t("worktreeLayout.actionTarget", { project, branch })}{reason ? `. ${reason}` : null}</span>
      {failed && onOpenLogs && <Button size="icon-sm" variant="ghost" aria-label={failureLogs} title={failureLogs} onClick={onOpenLogs}><ScrollText aria-hidden /></Button>}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={menuTriggerRef} variant="ghost" size="icon-sm" aria-label={t("worktreeLayout.moreForProject", { branch, project })}><MoreHorizontal aria-hidden /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60 max-w-[calc(100vw-1rem)] motion-reduce:animate-none!">
          <DropdownMenuItem onSelect={onDetails}><Info aria-hidden />{t("row.details")}{keys("↵")}</DropdownMenuItem>
          {copyBranch && <DropdownMenuItem onSelect={() => onCopy("branch")}><Copy aria-hidden />{t("copy.branch")}{keys(COPY_KEYS.branch)}</DropdownMenuItem>}
          <DropdownMenuItem onSelect={() => onCopy("path")}><FolderOpen aria-hidden />{t("copy.path")}{keys(COPY_KEYS.path)}</DropdownMenuItem>
          {groups.map(group => (
            <Fragment key={group[0].id}>
              <DropdownMenuSeparator />
              {group.map(action => (
                <Fragment key={action.id}>
                  <DropdownMenuItem disabled={action.disabled} aria-describedby={action.reason ? `${id}-${action.reason}` : undefined} onSelect={() => onRun(action, null)}>
                    {ICONS[action.id]}{t(action.title)}{keys(ACTION_KEYS[action.id])}
                  </DropdownMenuItem>
                  {action.reason && explains(action) && <p id={`${id}-${action.reason}`} className="pr-1.5 pb-1 pl-7 text-xs text-pretty text-muted-foreground">{t(action.reason)}</p>}
                </Fragment>
              ))}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

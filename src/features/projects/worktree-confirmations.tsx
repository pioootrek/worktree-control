"use client";

import { useRef } from "react";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/i18n/provider";
import { ForceReleaseDialog, ForceStopDialog } from "./confirm-dialog";
import type { HolderKind } from "./registry-claims";
import type { ForceTargetState } from "./use-force-target";
import type { WorktreeActionId } from "./worktree-actions";

export type ConfirmedAction = Extract<WorktreeActionId, "switch" | "restart" | "stop" | "force-stop" | "force-release">;

/** The question before an action of one worktree that a running server or another session feels. */
export function WorktreeConfirmations({ asked, name, branch, from, port, holderKind, force, sendable, onClose, onConfirm, onCloseAutoFocus }: {
  asked: ConfirmedAction | null;
  /** The project and the branch, for a dialog that reads on its own. */
  name: string;
  branch: string;
  /** Where the server runs now, which a switch stops. */
  from: string;
  port: number;
  holderKind: HolderKind | null;
  force: ForceTargetState;
  /** Whether the action may still be sent: the row may have changed under the open question. */
  sendable: (id: ConfirmedAction) => boolean;
  onClose: () => void;
  onConfirm: (id: ConfirmedAction) => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useI18n();
  const confirmButton = useRef<HTMLButtonElement>(null);
  const change = (open: boolean) => { if (!open) onClose(); };

  return (
    <>
      {/* Enter confirms a restart; a stop and a switch start on Cancel, so they need a deliberate second step. */}
      {(["switch", "restart", "stop"] as const).map(id => (
        <AlertDialog key={id} open={asked === id} onOpenChange={change}>
          <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}
            onOpenAutoFocus={id === "restart" ? event => { event.preventDefault(); confirmButton.current?.focus(); } : undefined}>
            <AlertDialogHeader>
              <AlertDialogTitle className="wrap-anywhere">{id === "switch" ? t("row.switchTitle", { branch }) : t(`row.${id}`)}</AlertDialogTitle>
              <AlertDialogDescription className="wrap-anywhere">
                {id === "switch" ? t("row.switchDescription", { from, to: branch, port }) : t(`accountControls.confirm.${id}`, { name })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
              <AlertDialogAction ref={id === "restart" ? confirmButton : undefined} disabled={!sendable(id)} onClick={() => onConfirm(id)}>{t(`row.${id}`)}</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ))}
      <ForceReleaseDialog open={asked === "force-release"} onOpenChange={change} target={force} name={name} disabled={!sendable("force-release")}
        onReload={force.prepare} onConfirm={() => onConfirm("force-release")} onCloseAutoFocus={onCloseAutoFocus} />
      <ForceStopDialog open={asked === "force-stop"} onOpenChange={change} holderKind={holderKind} name={name} disabled={!sendable("force-stop")}
        onConfirm={() => onConfirm("force-stop")} onCloseAutoFocus={onCloseAutoFocus} />
    </>
  );
}

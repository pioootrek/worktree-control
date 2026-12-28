"use client";

import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/i18n/provider";
import type { HolderKind } from "@/features/projects/registry-claims";
import type { ForceTargetState } from "@/features/projects/use-force-target";

/**
 * One confirmation before a registration action that other sessions or a running server feel: a forced release,
 * a stop, a restart or a switch. The dialog only asks; the action it confirms is sent by the caller, and the
 * controller decides whether it may happen. Focus returns through `onCloseAutoFocus`.
 */
export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel, instead, mark, disabled = false, onConfirm, onCloseAutoFocus, children }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  /** What the user will rather do: closes the dialog as the main answer, in place of "Cancel". */
  instead?: string;
  /** An attribute that names the confirming button. */
  mark?: `data-${string}`;
  disabled?: boolean;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** Extra content under the description, such as the state of what the confirmation names. */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription className="break-words">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        {children}
        <AlertDialogFooter>
          {instead === undefined && <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>}
          <AlertDialogAction variant={instead === undefined ? "default" : "outline"} disabled={disabled} onClick={onConfirm} {...(mark === undefined ? {} : { [mark]: "" })}>{confirmLabel}</AlertDialogAction>
          {instead !== undefined && <AlertDialogCancel variant="default">{instead}</AlertDialogCancel>}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The forced release of a claim another session holds. The text names no holder kind it does not know: the holder
 * may be another tab, a person or an agent, and it may still be working. Releasing the claim does not stop the server.
 */
export function ForceReleaseDialog({ open, onOpenChange, target, name, disabled, onConfirm, onReload, onCloseAutoFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The state of the claim the confirmation names; the confirmation is possible only once it is `ready`. */
  target: Pick<ForceTargetState, "phase" | "target">;
  name: string;
  disabled?: boolean;
  onConfirm: () => void;
  /** Reads the claim again: a failed or changed target is replaced by a new one the human confirms anew. */
  onReload: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useI18n();
  const holderKind = target.target?.holderKind ?? null;
  const held = holderKind === null ? "" : ` ${t("registration.heldBy", { holder: t(`registration.holder.${holderKind}`) })}`;
  const note = target.phase === "loading" || target.phase === "idle" ? t("registration.forceTargetLoading")
    : target.phase === "failed" ? t("registration.forceTargetFailed")
      : target.phase === "changed" ? t("registration.forceTargetChanged") : null;
  return (
    <ConfirmDialog open={open} onOpenChange={onOpenChange} title={t("project.forceRelease")}
      description={`${t("registration.forceReleaseConfirm", { name })}${held}`} confirmLabel={t("project.forceRelease")}
      disabled={disabled === true || target.phase !== "ready"} onConfirm={onConfirm} {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}>
      {note !== null && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" role="status" data-force-target={target.phase}>
          <span className="min-w-0 break-words">{note}</span>
          {(target.phase === "failed" || target.phase === "changed") && <Button size="sm" variant="outline" onClick={onReload}>{t("registration.forceTargetReload")}</Button>}
        </div>
      )}
    </ConfirmDialog>
  );
}

/**
 * The forced stop of the server another session's claim protects (`runtime.force_stop`). It is separate from the
 * forced release: the server stops and the claim stays held; a process that cannot be confirmed as the server's own is
 * never killed. The holder may still be working with the server.
 */
export function ForceStopDialog({ open, onOpenChange, holderKind, name, disabled, onConfirm, onCloseAutoFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  holderKind: HolderKind | null;
  name: string;
  disabled?: boolean;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useI18n();
  const held = holderKind === null ? "" : ` ${t("registration.heldBy", { holder: t(`registration.holder.${holderKind}`) })}`;
  return (
    <ConfirmDialog open={open} onOpenChange={onOpenChange} title={t("registration.forceStop")}
      description={`${t("registration.forceStopConfirm", { name })}${held}`} confirmLabel={t("registration.forceStop")}
      {...(disabled === undefined ? {} : { disabled })} onConfirm={onConfirm} {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})} />
  );
}

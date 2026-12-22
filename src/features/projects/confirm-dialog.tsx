"use client";

import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useI18n } from "@/i18n/provider";
import type { HolderKind } from "@/features/projects/registry-claims";

/**
 * One confirmation before a registration action that other sessions or a running server feel: a forced release,
 * a stop, a restart or a switch. The dialog only asks; the action it confirms is sent by the caller, and the
 * controller decides whether it may happen. Focus returns through `onCloseAutoFocus`.
 */
export function ConfirmDialog({ open, onOpenChange, title, description, confirmLabel, disabled = false, onConfirm, onCloseAutoFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  disabled?: boolean;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useI18n();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription className="break-words">{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={disabled} onClick={onConfirm}>{confirmLabel}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The forced release of a claim another session holds. The text names no holder kind it does not know: the holder
 * may be another tab, a person or an agent, and it may still be working. Releasing the claim does not stop the server.
 */
export function ForceReleaseDialog({ open, onOpenChange, holderKind, name, disabled, onConfirm, onCloseAutoFocus }: {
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
    <ConfirmDialog open={open} onOpenChange={onOpenChange} title={t("project.forceRelease")}
      description={`${t("registration.forceReleaseConfirm", { name })}${held}`} confirmLabel={t("project.forceRelease")}
      {...(disabled === undefined ? {} : { disabled })} onConfirm={onConfirm} {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})} />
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

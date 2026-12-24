"use client";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";

import { UserSchedulesSection } from "./user-schedules-section";

export function UserSchedulesDialog({ token, restore, onOpenChange, returnFocus }: {
  token: string;
  restore: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocus: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t("common.close")} className="max-h-[90dvh] grid-cols-1 overflow-y-auto sm:max-w-3xl" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader><DialogTitle>{t("userBackups.title")}</DialogTitle><DialogDescription>{t("userBackups.description")}</DialogDescription></DialogHeader>
        <UserSchedulesSection token={token} restore={restore} />
      </DialogContent>
    </Dialog>
  );
}

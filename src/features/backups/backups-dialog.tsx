"use client";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";

import { BackupsSection } from "./backups-section";

export function BackupsDialog({ token, open, onOpenChange, returnFocus }: { token: string; open: boolean; onOpenChange: (open: boolean) => void; returnFocus: () => void }) {
  const { t } = useI18n();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t("common.close")} className="max-h-[90dvh] grid-cols-1 overflow-y-auto sm:max-w-3xl" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader><DialogTitle>{t("backups.title")}</DialogTitle><DialogDescription>{t("backups.description")}</DialogDescription></DialogHeader>
        <BackupsSection token={token} />
      </DialogContent>
    </Dialog>
  );
}

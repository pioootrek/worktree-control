"use client";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";
import { Users } from "lucide-react";
import { InstallationAccountsSection } from "./installation-accounts-section";

/** The read-only accounts of the installation in a dialog, reached from the System menu. Mounted only while open, under a key of the token. */
export function InstallationAccountsDialog({ token, openAccess, onOpenChange, returnFocus }: {
  token: string;
  /** The dashboard's open-mode placeholder; it is recognized and never sent. */
  openAccess: string;
  onOpenChange: (open: boolean) => void;
  returnFocus: () => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t("common.close")} className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl" onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Users className="size-5" aria-hidden />{t("accountAdmin.title")}</DialogTitle>
          <DialogDescription>{t("accountAdmin.installation.description")}</DialogDescription>
        </DialogHeader>
        <InstallationAccountsSection token={token} openAccess={openAccess} />
      </DialogContent>
    </Dialog>
  );
}

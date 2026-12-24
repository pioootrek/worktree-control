"use client";

import { ShieldCheck } from "lucide-react";
import { useState, type ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { RegistrationConfiguration } from "@/features/configuration/configuration-model";
import { TlsSection } from "@/features/configuration/tls-section";
import { useI18n } from "@/i18n/provider";

/** `TlsSection` in a dialog, for the screens without the Configuration view. Each opening starts from the shown configuration. */
export function TlsSettingsDialog({ configuration, ...section }: Omit<ComponentProps<typeof TlsSection>, "configuration" | "onSaved" | "onCancel"> & {
  configuration: RegistrationConfiguration | null;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("tls.settings")} title={t("tls.settings")} disabled={!configuration || !section.session}>
          <ShieldCheck aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl" closeLabel={t("common.close")}>
        <DialogHeader>
          <DialogTitle>{t("tls.title")}</DialogTitle>
          <DialogDescription>{t("tls.description", { name: section.name })}</DialogDescription>
        </DialogHeader>
        {configuration
          ? <TlsSection {...section} configuration={configuration} onSaved={close} onCancel={close} />
          : <p role="status" className="text-sm text-muted-foreground">{t("configuration.unavailable")}</p>}
      </DialogContent>
    </Dialog>
  );
}

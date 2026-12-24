"use client";

import { Variable } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { RegistrationConfiguration } from "@/features/configuration/configuration-model";
import { useI18n } from "@/i18n/provider";
import { ProfilesSection } from "./profiles-section";
import type { ProfileEditorOptions } from "./use-profile-editor";

/**
 * `ProfilesSection` in a dialog, for the screens without the Configuration view. Each opening starts from the shown
 * configuration; closing unmounts the section and with it every literal. Only the newest revision seen stays, so a
 * dialog opened again from an older cached structure still knows that it is past.
 */
export function EnvironmentSettingsDialog({ configuration, ...options }: Omit<ProfileEditorOptions, "configuration" | "seen" | "onSeen"> & {
  configuration: RegistrationConfiguration | null;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(0);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("environment.settings")} title={t("environment.settings")} disabled={!configuration || !options.session}>
          <Variable aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl" closeLabel={t("common.close")}>
        <DialogHeader>
          <DialogTitle>{t("environment.title")}</DialogTitle>
          <DialogDescription>{t("environment.description", { name: options.name })}</DialogDescription>
        </DialogHeader>
        {configuration
          ? <ProfilesSection {...options} configuration={configuration} seen={seen} onSeen={revision => setSeen(known => Math.max(known, revision))}
              initialView="text" nameAlwaysShown />
          : <p role="status" className="text-sm text-muted-foreground">{t("configuration.unavailable")}</p>}
      </DialogContent>
    </Dialog>
  );
}

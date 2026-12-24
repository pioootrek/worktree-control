"use client";

import { Gamepad2 } from "lucide-react";
import { useState, type ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { GodotWebSection } from "@/features/configuration/godot-web-section";
import { useI18n } from "@/i18n/provider";

/** `GodotWebSection` in a dialog, for the screens without the Configuration view. Each opening starts from the saved configuration. */
export function GodotWebSettingsDialog(section: Omit<ComponentProps<typeof GodotWebSection>, "writable" | "onSaved" | "onCancel">) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("godotWeb.settings")} title={t("godotWeb.settings")}>
          <Gamepad2 aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl" closeLabel={t("common.close")}>
        <DialogHeader>
          <DialogTitle>{t("godotWeb.title")}</DialogTitle>
          <DialogDescription>{t("godotWeb.description")}</DialogDescription>
        </DialogHeader>
        <GodotWebSection {...section} onSaved={close} onCancel={close} />
      </DialogContent>
    </Dialog>
  );
}

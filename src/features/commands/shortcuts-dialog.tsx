"use client";

import { useId } from "react";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n/provider";

import { COMMAND_GROUPS, commandForShortcut, type RegisteredCommand } from "./registry";
import { ShortcutKeys, useApplePlatform } from "./shortcut-keys";
import { setSingleKeysEnabled, useSingleKeysEnabled } from "./shortcut-setting";
import { PALETTE_SHORTCUT, SEARCH_SHORTCUT } from "./shortcuts";

export function ShortcutsDialog({ open, commands, onClose }: { open: boolean; commands: readonly RegisteredCommand[]; onClose: () => void }) {
  const { t } = useI18n();
  const apple = useApplePlatform();
  const singleKeys = useSingleKeysEnabled();
  const switchId = useId();
  const hintId = useId();

  const groups = COMMAND_GROUPS.map((group) => ({
    group,
    rows: commands.flatMap((command) => command.group === group && command.shortcut && commandForShortcut(commands, command.shortcut) === command
      ? [{ title: command.title, shortcut: command.shortcut }]
      : []),
  })).filter(({ rows }) => rows.length > 0);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent closeLabel={t("common.close")} className="motion-reduce:animate-none! sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("shortcuts.title")}</DialogTitle>
          <DialogDescription>{t("shortcuts.description")}</DialogDescription>
        </DialogHeader>
        <div className="flex items-start justify-between gap-4 rounded-lg border px-3 py-2.5">
          <div className="grid gap-1">
            <Label htmlFor={switchId}>{t("shortcuts.singleKeys")}</Label>
            <p id={hintId} className="text-xs text-muted-foreground">{t("shortcuts.singleKeysHint", { key: apple ? "⌘K" : "Ctrl+K" })}</p>
          </div>
          <Switch id={switchId} aria-describedby={hintId} checked={singleKeys} onCheckedChange={setSingleKeysEnabled} />
        </div>
        <ShortcutGroup heading={t("shortcuts.general")} rows={[
          { title: t("shortcuts.openPalette"), shortcut: PALETTE_SHORTCUT },
          { title: t("shortcuts.focusSearch"), shortcut: SEARCH_SHORTCUT },
        ]} />
        {groups.map(({ group, rows }) => <ShortcutGroup key={group} heading={t(`commands.group.${group}`)} rows={rows} />)}
      </DialogContent>
    </Dialog>
  );
}

function ShortcutGroup({ heading, rows }: { heading: string; rows: readonly { title: string; shortcut: string }[] }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId} className="pb-1 text-xs font-medium text-muted-foreground">{heading}</h3>
      <ul className="divide-y border-y">
        {rows.map(({ title, shortcut }) => (
          <li key={shortcut} className="flex min-h-8 items-center justify-between gap-4 py-1">
            <span className="min-w-0 wrap-anywhere">{title}</span>
            <ShortcutKeys shortcut={shortcut} />
          </li>
        ))}
      </ul>
    </section>
  );
}

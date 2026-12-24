"use client";

import { ArrowLeft, ChevronRight } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandItemDetail, CommandList } from "@/components/ui/command";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

import { matchCommands, paletteSections } from "./palette-sections";
import type { Command as PaletteCommand, RegisteredCommand } from "./registry";
import { ShortcutKeys } from "./shortcut-keys";
import { useSingleKeysEnabled } from "./shortcut-setting";

interface PaletteContentProps {
  commands: readonly RegisteredCommand[];
  recent: readonly string[];
  /** A command whose choices are shown first, for a shortcut that needs a choice. */
  initialCommandId: string | null;
  /** `commandId` is the first-level command, also when `run` belongs to one of its choices. */
  onRun: (commandId: string, run: () => void) => void;
}

export function CommandPalette({ open, onClose, onCloseAutoFocus, ...content }: PaletteContentProps & {
  open: boolean;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const { t } = useI18n();
  return (
    <CommandDialog open={open} onOpenChange={(next) => { if (!next) onClose(); }} title={t("commands.title")} onCloseAutoFocus={onCloseAutoFocus}>
      <PaletteContent {...content} />
    </CommandDialog>
  );
}

function PaletteContent({ commands, recent, initialCommandId, onRun }: PaletteContentProps) {
  const [parentId, setParentId] = useState(initialCommandId);
  const parent = commands.find((command) => command.id === parentId && command.choices);

  // Each level is mounted anew: cmdk then starts with an empty query and its first entry highlighted and announced.
  return (
    <PaletteLevel
      key={parent?.id ?? ""}
      commands={commands}
      recent={recent}
      parent={parent}
      onBack={() => setParentId(null)}
      onSelect={(command) => {
        if (command.disabled) return;
        if (command.choices) setParentId(command.id);
        else onRun(parent?.id ?? command.id, command.run);
      }}
    />
  );
}

function PaletteLevel({ commands, recent, parent, onBack, onSelect }: {
  commands: readonly RegisteredCommand[];
  recent: readonly string[];
  parent: RegisteredCommand | undefined;
  onBack: () => void;
  onSelect: (command: PaletteCommand) => void;
}) {
  const { t } = useI18n();
  const singleKeys = useSingleKeysEnabled();
  const [query, setQuery] = useState("");

  const sections: { key: string; heading: string; target?: string; commands: readonly (PaletteCommand & { target?: string })[] }[] = parent
    ? [{ key: parent.id, heading: parent.title, commands: matchCommands<PaletteCommand>(parent.choices ?? [], query) }]
    : paletteSections(commands, query, recent).map(({ group, target, commands: own }) => {
      const name = t(`commands.group.${group}`);
      return { key: group, heading: target ? t("commands.groupTarget", { group: name, target }) : name, target, commands: own };
    });
  const empty = sections.every((section) => section.commands.length === 0);

  return (
    <Command
      label={parent?.title ?? t("commands.title")}
      onKeyDown={(event) => {
        // A held Backspace that empties the query must not also leave the level.
        if (!parent || event.key !== "Backspace" || query || event.repeat || event.nativeEvent.isComposing) return;
        event.preventDefault();
        onBack();
      }}
    >
      <CommandInput
        autoFocus
        value={query}
        onValueChange={setQuery}
        placeholder={parent?.title ?? t("commands.placeholder")}
        leading={parent && (
          <Button variant="ghost" size="icon-xs" className="-ml-1" aria-label={t("commands.back")} onClick={onBack} onKeyDown={(event) => { if (event.key === "Enter") event.stopPropagation(); }}>
            <ArrowLeft aria-hidden />
          </Button>
        )}
      />
      <CommandList label={parent?.title ?? t("commands.title")}>
        {sections.map((section) => section.commands.length > 0 && (
          <CommandGroup key={section.key} heading={section.heading} className="**:[[cmdk-group-heading]]:truncate">
            {section.commands.map((command) => <PaletteItem key={command.id} command={command} target={command.target === section.target ? undefined : command.target} showShortcut={singleKeys} onSelect={() => onSelect(command)} />)}
          </CommandGroup>
        ))}
      </CommandList>
      <CommandEmpty>{empty && (query.trim() ? t("commands.noMatch", { query: query.trim() }) : t("commands.none"))}</CommandEmpty>
    </Command>
  );
}

/**
 * An unavailable command stays reachable, so that its reason can be read and heard; choosing it does nothing. `target`
 * is what the command acts on where the heading does not say it, as among the recent ones.
 */
function PaletteItem({ command, target, showShortcut, onSelect }: { command: PaletteCommand; target?: string; showShortcut: boolean; onSelect: () => void }) {
  const { t } = useI18n();
  const Icon = command.icon;
  return (
    <CommandItem value={command.id} onSelect={onSelect}>
      {Icon && <Icon className="text-muted-foreground" aria-hidden />}
      <span className="min-w-0 flex-1">
        <span className={cn("block wrap-anywhere", command.disabled && "text-muted-foreground")}>{command.title}</span>
        {target && <CommandItemDetail className="truncate font-mono" title={target}>{target}</CommandItemDetail>}
        {command.hint && <CommandItemDetail className="font-mono">{command.hint}</CommandItemDetail>}
        {command.disabled && <CommandItemDetail>{t("commands.unavailable", { reason: command.disabled })}</CommandItemDetail>}
      </span>
      {command.shortcut && showShortcut && <ShortcutKeys shortcut={command.shortcut} className="max-sm:hidden" />}
      {command.choices && <ChevronRight className="text-muted-foreground" aria-hidden />}
    </CommandItem>
  );
}

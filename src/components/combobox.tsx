"use client";

import { Check, ChevronsUpDown, type LucideIcon } from "lucide-react";
import { type ReactNode, type Ref, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandItemDetail, CommandList, rankBySearch } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

export interface ComboboxItem {
  value: string;
  label: string;
  /** A second line that is a value, such as a path. It is searched too. */
  detail?: string;
  icon?: LucideIcon;
  /** A short state at the end of the row, in words and not only in colour. */
  state?: ReactNode;
  /** The `ComboboxGroup` it stands in. Items without one come first. */
  group?: string;
}

export interface ComboboxGroup {
  id: string;
  /** Its heading, searched with every item in it. */
  label: string;
  /** Said in place of the items of a group without any. */
  note?: string;
}

interface ComboboxAction { label: string; icon: LucideIcon; run: () => void }

interface ComboboxProps {
  label: string;
  items: readonly ComboboxItem[];
  /** In their order; left out, the items make one list. */
  groups?: readonly ComboboxGroup[];
  value: string | null;
  onValueChange: (value: string) => void;
  /** Reports the choice of the item already chosen as well. */
  reportsSame?: boolean;
  /** Shown while no item is chosen. */
  placeholder: string;
  /** What the list offers below its items, such as project management. It runs when the list has closed. */
  actions?: readonly ComboboxAction[];
  disabled?: boolean;
  triggerRef?: Ref<HTMLButtonElement>;
  /** The ID of the text that explains the choice or its problem. */
  describedBy?: string;
  className?: string;
}

/** A searchable choice of one item. */
export function Combobox({ label, items, groups = [], value, onValueChange, reportsSame = false, placeholder, actions = [], disabled, triggerRef, describedBy, className }: ComboboxProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const chosenAction = useRef<ComboboxAction | null>(null);
  const labelId = useId();
  const valueId = useId();

  const selected = items.find((item) => item.value === value);
  const groupLabel = (id: string | undefined) => groups.find((group) => group.id === id)?.label;
  const matches = rankBySearch(items, query, (item) => [item.label, item.detail, groupLabel(item.group)].filter((text) => text !== undefined));
  const notes = rankBySearch(groups.filter(({ id, note }) => note && !items.some((item) => item.group === id)), query, (group) => [group.label]);
  const sections = [
    { id: "", label: undefined, note: undefined, items: matches.filter((item) => groupLabel(item.group) === undefined) },
    ...groups.map((group) => ({ ...group, note: notes.includes(group) ? group.note : undefined, items: matches.filter((item) => item.group === group.id) })),
  ].filter((section) => section.items.length > 0 || section.note);
  const SelectedIcon = selected?.icon;
  const changeOpen = (next: boolean) => { setOpen(next); if (next) setQuery(""); };

  // Modal, so that the list also scrolls when the combobox stands in a dialog.
  return (
    <Popover open={open} onOpenChange={changeOpen} modal>
      <PopoverTrigger asChild>
        <Button
          ref={triggerRef}
          variant="outline"
          role="combobox"
          data-slot="combobox-trigger"
          aria-labelledby={`${labelId} ${valueId}`}
          aria-describedby={describedBy}
          disabled={disabled}
          className={cn("w-full min-w-0 justify-start gap-2 text-left sm:w-auto sm:max-w-96", className)}
        >
          {SelectedIcon && <SelectedIcon className="text-muted-foreground" aria-hidden />}
          <span id={labelId} className="shrink-0 text-xs font-normal text-muted-foreground">{label}</span>
          <span id={valueId} className={cn("min-w-0 flex-1 truncate", !selected && "font-normal text-muted-foreground")}>{selected?.label ?? placeholder}</span>
          <ChevronsUpDown className="text-muted-foreground" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        collisionPadding={8}
        aria-label={label}
        className="max-h-(--radix-popover-content-available-height) w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0 sm:w-[max(var(--radix-popover-trigger-width),24rem)]"
        onCloseAutoFocus={() => {
          const action = chosenAction.current;
          chosenAction.current = null;
          // Radix focuses the trigger right after this handler; what the action opens starts from there.
          if (action) queueMicrotask(action.run);
        }}
      >
        <Command label={label} defaultValue={value ?? undefined}>
          <CommandInput value={query} onValueChange={setQuery} placeholder={t("commands.choice.search")} />
          <CommandList label={label} className="max-h-80">
            {sections.map((section) => (
              <CommandGroup key={section.id} heading={section.label}>
                {section.note && <p className="px-2 pb-1.5 text-xs text-muted-foreground">{section.note}</p>}
                {section.items.map((item) => {
                  const Icon = item.icon;
                  return (
                    <CommandItem
                      key={item.value}
                      value={item.value}
                      onSelect={() => { setOpen(false); if (reportsSame || item.value !== value) onValueChange(item.value); }}
                    >
                      {Icon && <Icon className="text-muted-foreground" aria-hidden />}
                      <span className="min-w-0 flex-1">
                        <span className="block wrap-anywhere">{item.label}</span>
                        {item.detail && <CommandItemDetail className="font-mono">{item.detail}</CommandItemDetail>}
                      </span>
                      {item.state && <span className="shrink-0 text-xs">{item.state}</span>}
                      {item === selected ? <><Check aria-hidden /><span className="sr-only">{t("commands.choice.selected")}</span></> : <span className="size-4 shrink-0" aria-hidden />}
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            ))}
          </CommandList>
          <CommandEmpty>{sections.length === 0 && (query.trim() ? t("commands.noMatch", { query: query.trim() }) : t("commands.choice.none"))}</CommandEmpty>
        </Command>
        {actions.length > 0 && (
          <div className="border-t p-1">
            {actions.map((action) => (
              <Button key={action.label} variant="ghost" className="w-full justify-start px-2 font-normal" onClick={() => { chosenAction.current = action; setOpen(false); }}>
                <action.icon aria-hidden />
                {action.label}
              </Button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

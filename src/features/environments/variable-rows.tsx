"use client";

import { Eye, EyeOff, Trash2, Undo2, X } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { VariableRow } from "@/features/configuration/configuration-model";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";

const EMPTY_KEYS = {
  empty: "environment.emptyValue", none: "environment.noValue", unset: "environment.valueUnsetPending", unread: "environment.valueUnread",
} as const satisfies Record<VariableRow["empty"], TranslationKey>;

const MARKS = {
  added: { key: "environment.mark.added", className: "border-success-foreground/25 bg-success text-success-foreground" },
  removed: { key: "environment.mark.removed", className: "bg-destructive/10 text-destructive" },
  changed: { key: "environment.mark.changed", className: "border-warning-foreground/25 bg-warning text-warning-foreground" },
} as const;

/**
 * The variables of a profile with their literals. A literal is masked; the page reveals at most the one the user asked
 * for, and offers no copy of any. The caller owns the draft and decides what each control does.
 */
export function VariableRows({ id, rows, label, values, writable, locked, invalid, revealed, onReveal, onEdit, onUndo, onRemove, onRestore, focusName }: {
  /** Prefix of the fields' element IDs. */
  id: string;
  rows: readonly VariableRow[];
  label: string;
  /** Whether the rows have a value field at all: the literals were read or may be written. */
  values: boolean;
  /** Whether the literals may be changed. */
  writable: boolean;
  /** A request is pending: its answer may settle or reshape the draft. */
  locked: boolean;
  invalid: readonly string[];
  /** The one variable whose literal is shown. */
  revealed: string | null;
  onReveal: (name: string | null) => void;
  onEdit: (name: string, value: string | null) => void;
  onUndo: (name: string) => void;
  /** Takes the variable out of the profile and puts it back; left out where names are not edited here. */
  onRemove?: (name: string) => void;
  onRestore?: (name: string) => void;
  /** A variable just added, whose field takes the focus. */
  focusName?: string | null;
}) {
  const { t } = useI18n();
  const action = (key: TranslationKey, variable: string, icon: typeof Eye, run: () => void, disabled = locked) => {
    const Icon = icon;
    const name = t(key, { variable });
    return <Button type="button" size="icon-sm" variant="ghost" className="text-muted-foreground" onClick={run} disabled={disabled} aria-label={name} title={name}><Icon aria-hidden /></Button>;
  };
  return (
    <ul className="min-w-0 divide-y rounded-lg border" aria-label={label} data-environment-rows>
      {rows.map(row => {
        const removed = row.mark === "removed";
        const shown = revealed === row.name;
        const field = values && !removed;
        const fieldId = `${id}-value-${row.name}`;
        const mark = row.mark === null ? null : MARKS[row.mark];
        const name = <span className={cn("min-w-0 font-mono text-xs break-all", removed && "text-muted-foreground line-through")}>{row.name}</span>;
        return (
          <li key={row.name} data-environment-value={row.name} data-variable-mark={row.mark ?? undefined}
            className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 px-3 py-1.5 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]">
            <div className={cn("flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1", field ? "col-span-2 sm:col-span-1" : "sm:col-span-2")}>
              {field ? <label htmlFor={fieldId} className="flex min-w-0">{name}</label> : name}
              {mark && <Badge className={mark.className} variant="outline">{t(mark.key)}</Badge>}
            </div>
            {field && (
              // `new-password` keeps the browser from offering to fill or save it.
              <Input id={fieldId} type={shown ? "text" : "password"} className="font-mono" autoComplete="new-password" spellCheck={false}
                autoFocus={focusName === row.name} value={row.value} placeholder={t(EMPTY_KEYS[row.empty])}
                readOnly={!writable || row.empty === "unset" || locked} aria-invalid={invalid.includes(row.name) || undefined}
                onChange={event => onEdit(row.name, event.target.value)} />
            )}
            <div className="flex justify-end">
              {field && row.value !== "" && action(shown ? "environment.hideValue" : "environment.showValue", row.name, shown ? EyeOff : Eye, () => onReveal(shown ? null : row.name), false)}
              {/* One place for both, so the focus stays when one turns into the other. */}
              {field && writable && (row.edited
                ? action("environment.undoValue", row.name, Undo2, () => { onUndo(row.name); document.getElementById(fieldId)?.focus(); })
                : row.unsettable && action("environment.unsetValue", row.name, X, () => onEdit(row.name, null)))}
              {removed ? onRestore && action("environment.restoreVariable", row.name, Undo2, () => onRestore(row.name))
                : onRemove && action("environment.removeVariable", row.name, Trash2, () => onRemove(row.name))}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

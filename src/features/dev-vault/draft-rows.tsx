"use client";

import { Eye, EyeOff, Plus, Trash2, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useI18n } from "@/i18n/provider";
import { VAULT_MAX_VARIABLES } from "@/shared/contracts/vault-dotenv";
import { DOTS } from "./secret-text";
import {
  addRow, changeRow, LIMITS, PROBLEM_KEYS, removeRow, restoreRow, rowMark, rowValue, type DraftRow, type DraftProblems, type VaultBase, type VaultDraft,
} from "./vault-model";

const MARKS = {
  added: { key: "vault.mark.added", className: "border-success-foreground/25 bg-success text-success-foreground" },
  removed: { key: "vault.mark.removed", className: "bg-destructive/10 text-destructive" },
  changed: { key: "vault.mark.changed", className: "border-warning-foreground/25 bg-warning text-warning-foreground" },
} as const;

/** The variables of a draft. A value is in its field only while the row is open; a hidden one is a button that opens it. */
export function DraftRows({ id, draft, base, isNew, problems, open, setOpen, locked, onChange, onDotenv }: {
  id: string;
  draft: VaultDraft;
  base: VaultBase;
  isNew: boolean;
  problems: DraftProblems;
  /** The rows whose values are on the page. */
  open: ReadonlySet<number>;
  setOpen: (open: ReadonlySet<number>) => void;
  locked: boolean;
  onChange: (draft: VaultDraft) => void;
  /** A line or a whole .env was pasted into a name, with or without problems. */
  onDotenv: (text: string) => void;
}) {
  const { t } = useI18n();
  /** The field that takes the focus once it is on the page. */
  const focus = useRef<string | null>(null);
  /** A pasted value of several lines, which a field would silently join into one. */
  const [multiline, setMultiline] = useState<number | null>(null);
  const add = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focus.current === null) return;
    const target = document.getElementById(focus.current) ?? add.current;
    target?.focus();
    // Typing into a value that was just opened replaces it.
    if (target instanceof HTMLInputElement && focus.current.startsWith(`${id}-value-`)) target.select();
    focus.current = null;
  });

  const nameId = (row: DraftRow) => `${id}-name-${row.key}`;
  const valueId = (row: DraftRow) => `${id}-value-${row.key}`;
  const show = (row: DraftRow, visible: boolean) => {
    const next = new Set(open);
    if (visible) next.add(row.key); else next.delete(row.key);
    setOpen(next);
    if (visible) focus.current = valueId(row);
  };
  const addOne = () => {
    onChange(addRow(draft));
    setOpen(new Set(open).add(draft.nextKey));
    focus.current = `${id}-name-${draft.nextKey}`;
  };
  const live = draft.rows.filter(row => !row.removed).length;

  return (
    <div className="grid min-w-0 gap-2">
      {draft.rows.length > 0 && (
        <ul aria-label={t("vault.variables")} className="min-w-0 divide-y rounded-lg border" data-vault-draft
          // A new entry is saved without a review, so Enter in one of its variables does not save it.
          onKeyDown={event => { if (isNew && event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault(); }}>
          {draft.rows.map(row => {
            const mark = isNew ? null : rowMark(row, base);
            const problem = multiline === row.key ? "invalid_value" : problems.rows.get(row.key) ?? null;
            const visible = open.has(row.key);
            const value = rowValue(row, base);
            const label = row.name || row.origin || t("vault.newVariable");
            const problemId = `${id}-problem-${row.key}`;
            const ofName = problem === "invalid_name" || problem === "reserved_name" || problem === "duplicate_name";
            const invalid = (wrong: boolean) => (problem !== null && wrong ? { "aria-invalid": true, "aria-describedby": problemId } : {});
            return (
              <li key={row.key} data-vault-draft-row={label} data-mark={mark ?? undefined}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 px-3 py-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_6.5rem_auto]">
                {row.removed ? (
                  <span className="min-w-0 font-mono text-xs break-all text-muted-foreground line-through sm:col-span-2">{row.origin}</span>
                ) : (
                  <>
                    <Input id={nameId(row)} value={row.name} readOnly={locked} autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="NAME" className="font-mono text-xs md:text-xs"
                      aria-label={t("vault.nameOf", { variable: label })} {...invalid(ofName)}
                      onChange={event => onChange(changeRow(draft, row.key, { name: event.target.value.trim() }))}
                      onPaste={event => {
                        // An assignment may hold a value, so it never goes into the name, which is always visible.
                        const text = event.clipboardData.getData("text/plain");
                        if (locked || !/[=\r\n]/.test(text.trim())) return;
                        event.preventDefault();
                        onDotenv(text);
                      }} />
                    <div className="min-w-0 max-sm:col-span-2 max-sm:row-start-2">
                      {visible ? (
                        <Input id={valueId(row)} value={value} readOnly={locked} autoComplete="off" autoCapitalize="off" spellCheck={false} className="font-mono text-xs md:text-xs"
                          aria-label={t("vault.valueOf", { variable: label })} placeholder={t("vault.value.empty")} {...invalid(!ofName)}
                          onChange={event => { setMultiline(null); onChange(changeRow(draft, row.key, { value: event.target.value })); }}
                          onPaste={event => {
                            const pasted = event.clipboardData.getData("text/plain").replace(/(?:\r?\n)+$/, "");
                            if (!/[\r\n]/.test(pasted)) return;
                            event.preventDefault();
                            setMultiline(row.key);
                          }} />
                      ) : (
                        <button type="button" disabled={locked} aria-label={t("vault.openValue", { variable: label })} data-invalid={problem !== null && !ofName || undefined} aria-describedby={problem !== null && !ofName ? problemId : undefined}
                          className="flex h-8 w-full min-w-0 cursor-text items-center rounded-lg border border-input px-2.5 text-left text-sm text-muted-foreground outline-none hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 data-invalid:border-destructive dark:bg-input/30"
                          onClick={() => show(row, true)}>
                          {value === "" ? <span className="italic">{t("vault.value.empty")}</span> : <span aria-hidden className="tracking-widest">{DOTS}</span>}
                        </button>
                      )}
                    </div>
                  </>
                )}
                <div className="flex justify-end empty:max-sm:hidden max-sm:col-span-2 max-sm:row-start-3 max-sm:justify-start">
                  {mark && <Badge variant="outline" className={MARKS[mark].className}>{t(MARKS[mark].key)}</Badge>}
                </div>
                <div className="flex items-center justify-end gap-0.5 max-sm:col-start-2 max-sm:row-start-1 sm:w-24">
                  {!row.removed && (
                    <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-pressed={visible}
                      aria-label={t(visible ? "vault.hideValue" : "vault.showValue", { variable: label })} title={t(visible ? "vault.hide" : "vault.show")} onClick={() => show(row, !visible)}>
                      {visible ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                    </Button>
                  )}
                  {(mark === "removed" || mark === "changed") && (
                    <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" disabled={locked} aria-label={t("vault.undoVariable", { variable: row.origin ?? label })} title={t("vault.undo")}
                      onClick={() => { setMultiline(null); onChange(restoreRow(draft, row.key)); focus.current = nameId(row); }}><Undo2 aria-hidden /></Button>
                  )}
                  {!row.removed && (
                    <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" disabled={locked} aria-label={t("vault.removeVariable", { variable: label })} title={t("vault.remove")}
                      onClick={() => {
                        const after = draft.rows[draft.rows.indexOf(row) + 1] ?? draft.rows[draft.rows.indexOf(row) - 1];
                        setMultiline(null);
                        onChange(removeRow(draft, row.key));
                        focus.current = after ? nameId(after) : "";
                      }}><Trash2 aria-hidden /></Button>
                  )}
                </div>
                {problem !== null && <p id={problemId} className="col-span-full text-xs text-destructive max-sm:row-start-4">{t(PROBLEM_KEYS[problem], LIMITS)}</p>}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button ref={add} type="button" variant="outline" size="sm" disabled={locked || live >= VAULT_MAX_VARIABLES} onClick={addOne}><Plus aria-hidden />{t("vault.addVariable")}</Button>
        {live > 0 && <span className="text-xs text-muted-foreground tabular-nums">{t("vault.variableCount", { count: live, limit: VAULT_MAX_VARIABLES })}</span>}
      </div>
    </div>
  );
}

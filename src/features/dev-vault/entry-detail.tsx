"use client";

import { ArrowLeft, Ellipsis, Eye, EyeOff, FileUp, GitCompareArrows, Pencil, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Value } from "@/components/value";
import { ViewEmpty } from "@/components/view-state";
import { useCommands, type Command } from "@/features/commands";
import { Busy, FailureNotice } from "@/features/configuration/section-parts";
import { useI18n } from "@/i18n/provider";
import { formatVaultDotenv } from "@/shared/contracts/vault-dotenv";
import type { VaultEntryDto, VaultResult } from "@/shared/contracts/vault-results";
import { SecretText } from "./secret-text";
import { useConceal } from "./use-conceal";
import { VaultFailure } from "./use-vault-session";
import type { VaultValues } from "./vault-model";

const FILTER_FROM = 9;

/** Reads the values of an entry for one use. What it answers belongs to the caller, who keeps no more than it shows. */
export type ReadEntry = (entryId: string) => Promise<VaultResult<"vault.read">>;

/**
 * One entry with its variables. No value is on the page, or in its state, until the user asks for it: showing one keeps
 * that one, and copying keeps none.
 */
export function EntryDetail({ entry, readEntry, writable, comparable, onBack, onEdit, onCompare, notify, onOutdated }: {
  entry: VaultEntryDto;
  readEntry: ReadEntry;
  writable: boolean;
  /** Another entry exists. */
  comparable: boolean;
  onBack: () => void;
  onEdit: (withDotenv: boolean) => void;
  onCompare: () => void;
  notify: (message: string) => void;
  /** A read gave a newer entry than the list holds. */
  onOutdated: () => void;
}) {
  const { t, locale } = useI18n();
  const [shown, setShown] = useState<{ revision: number; values: VaultValues } | null>(null);
  const [concealed, setConcealed] = useState(0);
  /** The newest revision known here, from the list or from a read. */
  const [newest, setNewest] = useState(entry.revision);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [filter, setFilter] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  /** Grows when values are hidden, so that a read still on its way shows nothing. */
  const epoch = useRef(0);

  useEffect(() => {
    // On a small screen the entry takes the place of the list.
    if (!window.matchMedia("(min-width: 64rem)").matches) heading.current?.focus();
  }, []);

  const conceal = useCallback(() => {
    epoch.current += 1;
    setShown(null);
    setConcealed(count => count + 1);
  }, []);
  // The page never shows a value of a revision that is no longer the stored one.
  if (shown && entry.revision > shown.revision) {
    setShown(null);
    setChanged(true);
  }
  // Nor does it keep one to copy by hand; one that came with the read of the newer revision stays.
  if (entry.revision > newest) {
    setNewest(entry.revision);
    setConcealed(count => count + 1);
  }
  // Copying by hand puts a value on the page too, so the timer always runs.
  useConceal(true, conceal);

  const read = useCallback(async () => {
    setFailure(null);
    setChanged(false);
    try {
      const answer = await readEntry(entry.entryId);
      setNewest(current => Math.max(current, answer.revision));
      if (answer.revision > entry.revision) onOutdated();
      return answer;
    } catch (cause) {
      setFailure(cause instanceof VaultFailure ? cause.message : t("vault.read.failed"));
      return null;
    }
  }, [entry.entryId, entry.revision, onOutdated, readEntry, t]);

  /** Shows one variable, or all of them. */
  const reveal = useCallback(async (name: string | null) => {
    const from = epoch.current;
    setPending(name ?? "");
    const answer = await read();
    setPending(null);
    if (!answer || epoch.current !== from) return;
    setShown(current => ({
      revision: answer.revision,
      values: name === null ? answer.values
        : { ...(current?.revision === answer.revision ? current.values : {}), ...(Object.hasOwn(answer.values, name) ? { [name]: answer.values[name]! } : {}) },
    }));
  }, [read]);
  const hide = (name: string) => setShown(current => {
    if (!current) return null;
    const values = Object.fromEntries(Object.entries(current.values).filter(([other]) => other !== name));
    return Object.keys(values).length === 0 ? null : { ...current, values };
  });

  const allShown = shown !== null && entry.variableNames.every(name => Object.hasOwn(shown.values, name));
  const toggleAll = useCallback(() => { if (allShown) conceal(); else void reveal(null); }, [allShown, conceal, reveal]);

  const omitted = useRef<string[]>([]);
  const dotenv = useCallback(async () => {
    const answer = await read();
    if (!answer) return null;
    const { text, omitted: left } = formatVaultDotenv(answer.values);
    omitted.current = left;
    return text;
  }, [read]);
  const dotenvCopied = useCallback(() => notify(omitted.current.length === 0 ? t("vault.copied.dotenv", { entry: entry.name })
    : t("vault.copied.dotenvPartly", { entry: entry.name, names: omitted.current.join(", ") })), [entry.name, notify, t]);

  const none = entry.variableNames.length === 0;
  const commands = useMemo<Command[]>(() => [
    ...(none ? [] : [{ id: "vault.reveal", title: t(allShown ? "vault.hideAll" : "vault.showAll"), icon: allShown ? EyeOff : Eye, shortcut: "x", run: toggleAll }]),
    ...(writable ? [
      { id: "vault.edit", title: t("vault.edit"), icon: Pencil, shortcut: "e", run: () => onEdit(false) },
      { id: "vault.updateFrom", title: t("vault.updateFrom"), icon: FileUp, run: () => onEdit(true) },
    ] : []),
    { id: "vault.compare", title: t("vault.compare"), icon: GitCompareArrows, run: onCompare, ...(comparable ? {} : { disabled: t("vault.compareNeedsTwo") }) },
  ], [allShown, comparable, none, onCompare, onEdit, t, toggleAll, writable]);
  useCommands("view", commands, entry.name);

  const back = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.preventDefault();
    onBack();
  };
  const names = entry.variableNames.filter(name => name.toLowerCase().includes(filter.trim().toLowerCase())).sort();

  return (
    <section aria-labelledby="vault-entry-heading" className="grid min-w-0 content-start gap-4" data-vault-entry={entry.entryId} onKeyDown={back}>
      <div className="grid gap-3">
        <Button type="button" variant="ghost" size="sm" className="-ml-2.5 w-fit text-muted-foreground" onClick={onBack}><ArrowLeft aria-hidden />{t("vault.back")}</Button>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0">
            <h2 id="vault-entry-heading" ref={heading} tabIndex={-1} className="text-lg font-semibold break-all outline-none">{entry.name}</h2>
            <p className="text-sm text-muted-foreground">
              {t("vault.entry.facts", { count: entry.variableNames.length, revision: entry.revision, time: new Date(entry.updatedAt).toLocaleString(locale) })}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {!none && (
              <Button type="button" variant="outline" size="sm" onClick={toggleAll} disabled={pending !== null} aria-pressed={allShown} data-vault-reveal-all>
                {pending === "" ? <Busy /> : allShown ? <EyeOff aria-hidden /> : <Eye aria-hidden />}{t(allShown ? "vault.hideAll" : "vault.showAll")}
              </Button>
            )}
            {!none && <CopyButton value={dotenv} label={t("vault.copyDotenv")} text={t("vault.copyDotenv")} dropOn={concealed} onCopied={dotenvCopied} />}
            {writable && <Button type="button" size="sm" onClick={() => onEdit(false)} data-vault-edit><Pencil aria-hidden />{t("vault.edit")}</Button>}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={t("vault.more", { entry: entry.name })}><Ellipsis aria-hidden /></Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto">
                {writable && <DropdownMenuItem onSelect={() => onEdit(true)}><FileUp aria-hidden />{t("vault.updateFrom")}</DropdownMenuItem>}
                <DropdownMenuItem onSelect={onCompare} disabled={!comparable}><GitCompareArrows aria-hidden />{t("vault.compare")}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </div>

      <FailureNotice message={failure} />
      {changed && <p role="status" className="text-sm text-muted-foreground">{t("vault.changedWhileShown")}</p>}

      {none ? (
        <ViewEmpty title={t("vault.entry.empty")} description={t("vault.entry.emptyHint")} />
      ) : (
        <div className="grid min-w-0 gap-2">
          {entry.variableNames.length >= FILTER_FROM && (
            <div className="relative sm:max-w-72">
              <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input type="search" className="pl-8" value={filter} onChange={event => setFilter(event.target.value)} placeholder={t("vault.filterVariables")} aria-label={t("vault.filterVariables")} />
            </div>
          )}
          <ul aria-label={t("vault.variablesOf", { entry: entry.name })} className="min-w-0 divide-y rounded-lg border" data-vault-variables>
            {names.map(name => {
              const value = shown && Object.hasOwn(shown.values, name) ? shown.values[name] : undefined;
              const visible = value !== undefined;
              return (
                <li key={name} data-vault-variable={name}
                  className="group/variable grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 px-3 py-1.5 text-sm hover:bg-muted/40 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto]">
                  <div className="flex min-w-0 items-center gap-1">
                    <span className="min-w-0 font-mono text-xs font-medium break-all">{name}</span>
                    <CopyButton value={name} label={t("vault.copyName", { variable: name })} onCopied={() => notify(t("vault.copied.name", { variable: name }))}
                      className="[@media(hover:hover)]:opacity-0 group-hover/variable:opacity-100 focus-visible:opacity-100 data-copy:opacity-100" />
                  </div>
                  <div className="min-w-0 max-sm:col-span-2 max-sm:row-start-2"><SecretText value={value} /></div>
                  <div className="flex items-center justify-end gap-0.5">
                    <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-pressed={visible} disabled={pending !== null}
                      aria-label={t(visible ? "vault.hideValue" : "vault.showValue", { variable: name })} title={t(visible ? "vault.hide" : "vault.show")}
                      onClick={() => (visible ? hide(name) : void reveal(name))}>
                      {pending === name ? <Busy /> : visible ? <EyeOff aria-hidden /> : <Eye aria-hidden />}
                    </Button>
                    <CopyButton label={t("vault.copyValue", { variable: name })} dropOn={concealed} className="size-7 [&_svg:not([class*='size-'])]:size-4"
                      onCopied={() => notify(t("vault.copied.value", { variable: name }))}
                      value={async () => {
                        const answer = await read();
                        if (answer && !Object.hasOwn(answer.values, name)) setFailure(t("vault.variableGone", { variable: name }));
                        return answer && Object.hasOwn(answer.values, name) ? answer.values[name]! : null;
                      }} />
                  </div>
                </li>
              );
            })}
          </ul>
          {names.length === 0 && <p className="px-3 text-sm text-muted-foreground">{t("vault.noVariableFound")}</p>}
          {shown && <p className="text-xs text-muted-foreground">{t("vault.concealHint")}</p>}
        </div>
      )}
      <Value kind="id" value={entry.entryId} label={t("vault.entry.id")} className="max-w-md" />
    </section>
  );
}

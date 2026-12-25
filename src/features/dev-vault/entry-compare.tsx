"use client";

import { ArrowLeft, Eye, EyeOff } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Combobox } from "@/components/combobox";
import { FilterSelect } from "@/components/filter-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { Busy } from "@/features/configuration/section-parts";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { VaultEntryDto } from "@/shared/contracts/vault-results";
import type { ReadEntry } from "./entry-detail";
import { SecretText } from "./secret-text";
import { useConceal } from "./use-conceal";
import { VaultFailure } from "./use-vault-session";
import { compareValues, type ComparedKind, type ComparedVariable, type VaultValues } from "./vault-model";

const KIND_CLASSES: Readonly<Record<ComparedKind, string>> = {
  same: "text-muted-foreground",
  changed: "border-warning-foreground/25 bg-warning text-warning-foreground",
  removed: "bg-muted",
  added: "bg-muted",
};
const FILTERS = ["different", "all", "changed", "removed", "added", "same"] as const;
type Filter = (typeof FILTERS)[number];

/** What two entries share and where they differ, name by name. Only the result is kept until the user asks for the values. */
export function EntryCompare({ entry, entries, readEntry, onBack }: {
  entry: VaultEntryDto;
  entries: readonly VaultEntryDto[];
  readEntry: ReadEntry;
  onBack: () => void;
}) {
  const { t } = useI18n();
  const others = entries.filter(({ entryId }) => entryId !== entry.entryId);
  const [otherId, setOtherId] = useState<string | null>(others.length === 1 ? others[0]!.entryId : null);
  const other = others.find(({ entryId }) => entryId === otherId) ?? null;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);

  return (
    <section aria-labelledby="vault-compare-heading" className="grid min-w-0 content-start gap-4" data-vault-compare>
      <Button type="button" variant="ghost" size="sm" className="-ml-2.5 w-fit text-muted-foreground" onClick={onBack}><ArrowLeft aria-hidden />{t("vault.compare.back", { entry: entry.name })}</Button>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="vault-compare-heading" ref={heading} tabIndex={-1} className="min-w-0 text-lg font-semibold break-all outline-none">{t("vault.compare.title", { entry: entry.name })}</h2>
        <Combobox label={t("vault.compare.with")} placeholder={t("vault.compare.choose")} value={otherId} onValueChange={setOtherId}
          items={others.map(({ entryId, name, variableNames }) => ({ value: entryId, label: name, state: t("vault.variablesCount", { count: variableNames.length }) }))} />
      </div>
      {other ? <Comparison key={other.entryId} left={entry} right={other} readEntry={readEntry} />
        : <ViewEmpty title={t("vault.compare.choose")} description={t("vault.compare.hint")} />}
    </section>
  );
}

function Comparison({ left, right, readEntry }: { left: VaultEntryDto; right: VaultEntryDto; readEntry: ReadEntry }) {
  const { t } = useI18n();
  const [compared, setCompared] = useState<{ variables: readonly ComparedVariable[]; left: number; right: number } | null>(null);
  /** An entry changed after it was compared: reading it again is up to the user. */
  const [outdated, setOutdated] = useState(false);
  const [values, setValues] = useState<{ left: VaultValues; right: VaultValues } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [filter, setFilter] = useState<Filter>("different");
  const epoch = useRef(0);
  if (compared && (left.revision > compared.left || right.revision > compared.right)) {
    setCompared(null);
    setValues(null);
    setOutdated(true);
  }
  const conceal = useCallback(() => { epoch.current += 1; setValues(null); }, []);
  useConceal(values !== null || pending, conceal);
  useEffect(() => () => { epoch.current += 1; }, []);

  const read = useCallback(async (show: boolean) => {
    const from = ++epoch.current;
    setPending(show);
    setFailure(null);
    setOutdated(false);
    try {
      const [one, two] = await Promise.all([readEntry(left.entryId), readEntry(right.entryId)]);
      if (epoch.current !== from) return;
      setOutdated(false);
      setCompared({ variables: compareValues(one.values, two.values), left: one.revision, right: two.revision });
      if (show) setValues({ left: one.values, right: two.values });
    } catch (cause) {
      if (epoch.current === from) setFailure(cause instanceof VaultFailure ? cause.message : t("vault.read.failed"));
    } finally {
      setPending(false);
    }
  }, [left.entryId, readEntry, right.entryId, t]);
  const first = useRef(read);
  useEffect(() => { void first.current(false); }, []);

  if (failure !== null) return <ViewFailed title={t("vault.compare.failed")} detail={failure} onRetry={() => void read(false)} />;
  if (outdated) return (
    <ViewEmpty title={t("vault.compare.outdated")} description={t("vault.compare.outdatedHint")} action={
      <Button type="button" variant="outline" size="sm" onClick={() => { document.getElementById("vault-compare-heading")?.focus(); void read(false); }}>{t("vault.compare.again")}</Button>} />
  );
  if (compared === null) return <ViewLoading shape="table" />;
  const { variables } = compared;

  const texts: Record<ComparedKind, string> = {
    same: t("vault.compare.same"), changed: t("vault.compare.changed"), removed: t("vault.compare.only", { entry: left.name }), added: t("vault.compare.only", { entry: right.name }),
  };
  const count = (kind: ComparedKind) => variables.filter(variable => variable.kind === kind).length;
  const matching = (choice: Filter) => variables.filter(({ kind }) => choice === "all" || (choice === "different" ? kind !== "same" : kind === choice));
  const found = matching(filter);
  const side = (at: "left" | "right", { name, kind }: ComparedVariable) => {
    if (kind === (at === "left" ? "added" : "removed")) return <span className="text-muted-foreground">{t("vault.compare.absent")}</span>;
    return <SecretText value={values?.[at][name]} />;
  };
  return (
    <div className="grid min-w-0 gap-3">
      <p className="text-sm" data-vault-compare-result>
        {count("same") === variables.length ? t("vault.compare.equal", { count: variables.length })
          : t("vault.compare.result", { changed: count("changed"), left: left.name, removed: count("removed"), right: right.name, added: count("added"), same: count("same") })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <FilterSelect label={t("vault.compare.show")} value={filter} onChange={value => setFilter(value as Filter)}
          options={FILTERS.map(choice => [choice, `${choice === "different" || choice === "all" ? t(`vault.compare.${choice}`) : texts[choice]} (${matching(choice).length})`] as const)} />
        {variables.length > 0 && (
          <Button type="button" variant="outline" size="sm" aria-pressed={values !== null} disabled={pending} onClick={() => (values ? conceal() : void read(true))}>
            {pending ? <Busy /> : values ? <EyeOff aria-hidden /> : <Eye aria-hidden />}{t(values ? "vault.hideAll" : "vault.showAll")}
          </Button>
        )}
      </div>
      {found.length === 0 ? <ViewEmpty title={t(filter === "different" ? "vault.compare.none" : "vault.noVariableFound")} /> : (
        <div role="table" aria-label={t("vault.compare.table", { left: left.name, right: right.name })} className="min-w-0 rounded-lg border text-sm">
          <div role="row" className="hidden grid-cols-[minmax(0,2fr)_9rem_minmax(0,3fr)_minmax(0,3fr)] gap-x-3 border-b px-3 py-1.5 text-xs text-muted-foreground md:grid">
            {[t("vault.variable"), t("vault.compare.state"), left.name, right.name].map((text, index) => <span key={index} role="columnheader" className="min-w-0 break-all">{text}</span>)}
          </div>
          {found.map(variable => (
            <div key={variable.name} role="row" data-vault-compared={variable.name} data-kind={variable.kind}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 border-b px-3 py-2 last:border-b-0 md:grid-cols-[minmax(0,2fr)_9rem_minmax(0,3fr)_minmax(0,3fr)]">
              <span role="cell" className="min-w-0 font-mono text-xs leading-5 font-medium break-all">{variable.name}</span>
              <span role="cell" className="min-w-0"><Badge variant="outline" className={cn("h-auto max-w-full whitespace-normal wrap-anywhere", KIND_CLASSES[variable.kind])}>{texts[variable.kind]}</Badge></span>
              {(["left", "right"] as const).map(at => (
                <span key={at} role="cell" className="min-w-0 max-md:col-span-2">
                  <span className="mr-2 text-xs text-muted-foreground md:hidden">{at === "left" ? left.name : right.name}:</span>{side(at, variable)}
                </span>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

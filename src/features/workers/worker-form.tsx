"use client";

import { Plus, TriangleAlert, UserCog } from "lucide-react";
import { useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from "react";

import { Combobox } from "@/components/combobox";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Value } from "@/components/value";
import { Busy, FormActions } from "@/features/configuration/section-parts";
import { useFocusPlace } from "@/features/exports/use-focus-place";
import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { WORKER_MAX_PRESETS } from "@/shared/contracts/remote-operations";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import type { Step } from "./saved-steps";
import { namedAccount, type Agents } from "./use-agents";
import type { Registration } from "./use-registration";
import {
  changesExecutor, changesNothing, draftInput, draftProblems, presetOffers, setupAfter, suggestedId, validPreset, type RegisterInput, type WorkerDraft, type WorkerMode, type WorkerProblem,
} from "./worker-model";
import { PLACES, RegistrationFailure, useKept, WRAPS, WRAPS_SMALL, type KnownPresets, type WorkerPlaces } from "./worker-parts";
import { problemText } from "./worker-texts";

/** From this many offers on, a filter stands above them. */
const FILTER_FROM = 9;

/**
 * Registers a worker or changes one. The page fills in what it can know: the ID from the name, the presets the project
 * has, the one account that fits. Another executor is confirmed first, because it ends what the present one is doing.
 * While the outcome of a registration is open the form is locked: only the same one, sent again, or the list settles it.
 */
export function WorkerForm({ registration, step, projectId, mode, workers, presets, agents, places, onClose }: {
  registration: Registration;
  step: Extract<Step, { kind: "form" }>;
  projectId: string;
  mode: WorkerMode;
  workers: readonly ProjectWorker[];
  presets: KnownPresets;
  agents: Agents;
  places: WorkerPlaces;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const { editing, draft } = step;
  const { sending, open, failure, change, send, repeat } = registration;
  const stored = editing === null ? null : workers.find(({ workerId }) => workerId === editing) ?? null;
  const others = new Set(workers.flatMap(({ workerId }) => (workerId === editing ? [] : [workerId])));
  const [checked, setChecked] = useState(false);
  const [typed, setTyped] = useState("");
  const [typedWrong, setTypedWrong] = useState(false);
  const [filter, setFilter] = useState("");
  /** The registration that waits for the user to confirm another executor. */
  const [replacing, setReplacing] = useState<RegisterInput | null>(null);
  const accountTrigger = useRef<HTMLButtonElement>(null);
  const { keep } = useFocusPlace();
  /** Asks before the open registration is dropped. */
  const [leaving, setLeaving] = useState(false);

  const locked = open || sending;
  const update = (part: Partial<WorkerDraft>) => { if (!locked) change({ ...draft, ...part }); };

  // The only account that can do the work is the answer already.
  const fitting = agents.items.filter(({ executor }) => executor === true);
  const only = mode === "better-auth" && draft.accountId === null && !agents.more && fitting.length === 1 ? fitting[0]!.accountId : null;
  const current: WorkerDraft = only === null ? draft : { ...draft, accountId: only };
  const problems = draftProblems(current, mode, others);
  const problem = (...names: WorkerProblem[]) => { const found = checked ? names.find(name => problems.includes(name)) : undefined; return found === undefined ? null : problemText(found, t); };
  // The page fills in the ID from the name, so without one the name is all that is missing.
  const idProblem = draft.workerId === "" && draft.name.trim() === "" ? null : problem("id", "idTaken");
  const input = draftInput(current, projectId, mode);
  // A worker the installation registered has to name an account before anything else.
  const unchanged = stored !== null && changesNothing(stored, input) && problems.length === 0;
  const renews = stored !== null && (changesExecutor(stored, input) || (mode === "better-auth" && stored.accountId === null));

  // The controller knows of another executor the page could not: one registered for another project, or a moment ago.
  const differs = failure?.reason === "worker_executor_differs";
  const [answered, setAnswered] = useState<typeof failure>(null);
  if (differs && answered !== failure) {
    setAnswered(failure);
    setReplacing(draftInput(current, projectId, mode, true));
  }

  const fields: Readonly<Record<WorkerProblem, () => HTMLElement | null>> = {
    name: () => document.getElementById(`${id}-name`), nameLong: () => document.getElementById(`${id}-name`), nameControl: () => document.getElementById(`${id}-name`),
    id: () => document.getElementById(`${id}-id`), idTaken: () => document.getElementById(`${id}-id`),
    presets: () => document.querySelector<HTMLElement>("[data-worker-presets] input, [data-worker-presets] [role=checkbox]"), presetsMany: () => document.querySelector<HTMLElement>("[data-worker-presets] [role=checkbox]"),
    account: () => accountTrigger.current ?? document.getElementById(`${id}-account`),
  };
  const deliver = (next: RegisterInput) => { keep(PLACES.save); send(next, setupAfter(stored, next)); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    if (open) { keep(PLACES.save); repeat(); return; }
    setChecked(true);
    if (problems.length > 0) { fields[problems[0]!]()?.focus(); return; }
    if (stored !== null && changesExecutor(stored, input)) setReplacing({ ...input, replaceExecutor: true });
    else deliver(input);
  };

  const offers = presetOffers(presets.ids, workers, draft.presetIds);
  const wanted = filter.trim().toLowerCase();
  const visible = offers.filter(offer => offer.toLowerCase().includes(wanted));
  const toggle = (preset: string, on: boolean) => update({ presetIds: on ? [...draft.presetIds, preset] : draft.presetIds.filter(chosen => chosen !== preset) });
  const add = () => {
    const preset = typed.trim();
    if (!validPreset(preset)) { setTypedWrong(true); return; }
    if (!draft.presetIds.includes(preset)) toggle(preset, true);
    setTyped("");
    setFilter("");
  };
  // A new worker met an ID that exists: most likely another machine, which needs an ID of its own.
  const exists = editing === null;
  const presetsProblem = problem("presets", "presetsMany") ?? (draft.presetIds.length > WORKER_MAX_PRESETS ? problemText("presetsMany", t) : null);
  const question = useKept(replacing);
  const executor = question?.accountId === undefined ? t("workers.replace.installation") : t("workers.replace.account", { account: namedAccount(agents, question.accountId) });

  return (
    <form aria-labelledby={`${id}-heading`} className="grid min-w-0 grid-cols-1 max-w-3xl content-start gap-6" onSubmit={submit} noValidate data-worker-form={editing ?? "new"}>
      <div className="grid gap-1">
        <h2 id={`${id}-heading`} tabIndex={-1} className="text-lg font-semibold wrap-anywhere outline-none" data-worker-heading>{editing === null ? t("workers.new") : t("workers.editing", { name: stored?.name ?? editing })}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t(editing === null ? "workers.newHint" : "workers.editHint")}</p>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-6 rounded-lg border p-4 sm:p-5">
        <Field label={t("workers.name")} htmlFor={`${id}-name`} noteId={`${id}-name-note`} problem={problem("name", "nameLong", "nameControl")} hint={t("workers.nameHint")}>
          <Input id={`${id}-name`} value={draft.name} readOnly={locked} autoComplete="off" placeholder={t("workers.namePlaceholder")} aria-invalid={problem("name", "nameLong", "nameControl") !== null || undefined} aria-describedby={`${id}-name-note`} className="max-w-md"
            onChange={event => update({ name: event.target.value, ...(draft.ownId ? {} : { workerId: suggestedId(event.target.value, draft.suffix) }) })} />
        </Field>

        {editing !== null ? <Value kind="id" value={editing} label={t("workers.id")} /> : (
          <Field label={t("workers.id")} htmlFor={`${id}-id`} noteId={`${id}-id-note`} problem={idProblem} hint={t("workers.idHint")}>
            <Input id={`${id}-id`} value={draft.workerId} readOnly={locked} autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={idProblem !== null || undefined} aria-describedby={`${id}-id-note`} className="max-w-md font-mono"
              onChange={event => update({ workerId: event.target.value, ownId: event.target.value !== "" })} />
          </Field>
        )}

        <fieldset className="@container grid min-w-0 grid-cols-1 gap-2" aria-describedby={`${id}-presets-note`} data-worker-presets>
          <legend className="mb-1.5 text-sm font-medium">{t("workers.presets")}</legend>
          {offers.length >= FILTER_FROM && <Input value={filter} onChange={event => setFilter(event.target.value)} placeholder={t("workers.presetsFilter")} aria-label={t("workers.presetsFilter")} autoComplete="off" className="max-w-md" />}
          {offers.length > 0 && (
            <ul className="grid max-h-64 min-w-0 max-w-xl gap-x-4 overflow-y-auto overscroll-contain rounded-md border p-1 @md:grid-cols-2">
              {visible.map((preset, index) => (
                <li key={preset} className="min-w-0">
                  <label htmlFor={`${id}-preset-${index}`} className={cn("flex min-h-9 min-w-0 items-center gap-2.5 rounded-sm px-2 py-1 text-sm", !locked && "cursor-pointer hover:bg-muted")}>
                    <Checkbox id={`${id}-preset-${index}`} checked={draft.presetIds.includes(preset)} disabled={locked} onCheckedChange={on => toggle(preset, on === true)} />
                    <span className="min-w-0 font-mono text-xs wrap-anywhere">{preset}</span>
                  </label>
                </li>
              ))}
              {visible.length === 0 && <li className="px-2 py-1.5 text-sm text-muted-foreground @md:col-span-2">{t("workers.presetsNoMatch")}</li>}
            </ul>
          )}
          {presets.loading && <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Busy />{t("workers.presetsLoading")}</p>}
          {!presets.loading && presets.failed && <p className="max-w-prose text-sm text-muted-foreground">{t("workers.presetsFailed")}</p>}
          {!presets.loading && !presets.failed && offers.length === 0 && <p className="max-w-prose text-sm text-muted-foreground">{t("workers.presetsNone")}</p>}
          <div className="flex max-w-md min-w-0 flex-wrap items-center gap-2">
            <Input value={typed} readOnly={locked} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="node:test" aria-label={t("workers.presetOther")} aria-invalid={typedWrong || undefined} aria-describedby={typedWrong ? `${id}-typed-note` : undefined} className="min-w-0 flex-1 basis-40 font-mono"
              onChange={event => { setTyped(event.target.value); setTypedWrong(false); }}
              onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); if (typed.trim() !== "") add(); } }} data-worker-preset-other />
            <Button type="button" variant="outline" className={WRAPS} disabled={locked || typed.trim() === ""} onClick={add}><Plus aria-hidden />{t("workers.presetAdd")}</Button>
          </div>
          {typedWrong && <p id={`${id}-typed-note`} role="alert" className="max-w-prose text-xs text-destructive">{t("workers.problem.preset")}</p>}
          <Note id={`${id}-presets-note`} problem={presetsProblem}>{t("workers.presetsHint", { count: draft.presetIds.length, most: WORKER_MAX_PRESETS })}</Note>
        </fieldset>

        {mode === "better-auth" && <AccountField id={id} agents={agents} accountId={current.accountId} chosen={draft.accountId !== null} locked={locked} problem={problem("account")} places={places} triggerRef={accountTrigger} onChoose={accountId => update({ accountId })} />}
      </div>

      {open && !sending && failure === null && <Alert variant="warning" data-worker-open><TriangleAlert aria-hidden /><AlertDescription>{t("workers.open")}</AlertDescription></Alert>}
      {failure !== null && !(differs && replacing !== null) && <RegistrationFailure failure={failure} earlier={open} onReauthenticate={places.reauthenticate} />}
      <FormActions>
        {unchanged && <p className="mr-auto text-sm text-muted-foreground">{t("workers.nothingChanged")}</p>}
        <Button type="button" variant="ghost" className={WRAPS} disabled={sending} onClick={() => { if (open) setLeaving(true); else onClose(); }} data-worker-cancel>{t(open ? "workers.backToList" : "common.cancel")}</Button>
        <Button type="submit" className={WRAPS} aria-disabled={sending || undefined} disabled={!sending && !open && unchanged} data-worker-save>{sending && <Busy />}{t(open ? "workers.sendAgain" : editing === null ? "workers.register" : renews ? "workers.registerAgain" : "workers.save")}</Button>
      </FormActions>

      <ConfirmDialog open={replacing !== null} onOpenChange={next => { if (!next) setReplacing(null); }} title={exists ? t("workers.exists.title", { id: question?.workerId ?? "" }) : t("workers.replace.title", { name: question?.name ?? "" })}
        description={exists ? t("workers.exists.explain") : executor} confirmLabel={t(exists ? "workers.exists.take" : "workers.replace.confirm")} {...(exists ? { instead: t("workers.exists.change") } : {})}
        onConfirm={() => { if (replacing) deliver(replacing); }}
        onCloseAutoFocus={event => {
          event.preventDefault();
          const field = exists && !sending ? document.getElementById(`${id}-id`) : null;
          if (field instanceof HTMLInputElement) { field.focus(); field.select(); } else document.querySelector<HTMLElement>(PLACES.save)?.focus();
        }}>
        {exists && <p className="text-sm">{t("workers.exists.same")}</p>}
        <ul className="grid list-disc gap-1.5 pl-5 text-sm" data-worker-replace>
          {exists && <li>{executor}</li>}
          <li>{t("workers.replace.ends")}</li>
          <li>{t(mode === "open" ? "workers.replace.refusedOpen" : "workers.replace.refused")}</li>
          <li>{t("workers.replace.projects")}</li>
        </ul>
      </ConfirmDialog>
      <ConfirmDialog open={leaving} onOpenChange={setLeaving} title={t("workers.leave.title")} description={t("workers.leave.explain")} confirmLabel={t("workers.backToList")} onConfirm={onClose}
        onCloseAutoFocus={event => { event.preventDefault(); document.querySelector<HTMLElement>("[data-worker-cancel]")?.focus(); }} />
    </form>
  );
}

/** The agent account the worker signs in with: one the page found, or its ID when it cannot list them all. */
function AccountField({ id, agents, accountId, chosen, locked, problem, places, triggerRef, onChoose }: {
  id: string;
  agents: Agents;
  accountId: string | null;
  /** The user chose it, and not the page. */
  chosen: boolean;
  locked: boolean;
  problem: string | null;
  places: WorkerPlaces;
  triggerRef: Ref<HTMLButtonElement>;
  onChoose: (accountId: string | null) => void;
}) {
  const { t } = useI18n();
  const { state, items, more } = agents;
  const agent = items.find(entry => entry.accountId === accountId) ?? null;
  const unlisted = state === "failed" || (state === "read" && more);
  const none = state === "read" && !more && items.length === 0;
  const unknown = accountId !== null && agent === null && state === "read" && !more;
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2" data-worker-account>
      <Field label={t("workers.account")} {...(unlisted ? { htmlFor: `${id}-account` } : {})} noteId={`${id}-account-note`} problem={problem} announced={items.length === 0 && !unlisted} hint={t(!chosen && accountId !== null ? "workers.accountOnly" : "workers.accountHint")}>
        {state === "loading" ? <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Busy />{t("workers.accountsLoading")}</p> : (
          <>
            {items.length > 0 && (
              <Combobox label={t("workers.accountShort")} value={accountId} placeholder={accountId ?? t("workers.accountChoose")} disabled={locked} triggerRef={triggerRef} describedBy={`${id}-account-note`} className="max-w-md sm:max-w-md"
                items={items.map(({ accountId: value, label, executor }) => ({ value, label: value, ...(label === null ? {} : { detail: label }), ...(executor === null ? {} : { state: <Badge variant={executor ? "secondary" : "outline"}>{t(executor ? "workers.accountFits" : "workers.accountLacks")}</Badge> }) }))} onValueChange={onChoose} />
            )}
            {unlisted && <Input id={`${id}-account`} value={accountId ?? ""} readOnly={locked} autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder={t("workers.accountId")} aria-label={t("workers.accountId")} aria-describedby={`${id}-account-note`} className="max-w-md font-mono" onChange={event => onChoose(event.target.value.trim() || null)} />}
          </>
        )}
      </Field>
      {none && <Hint text={t("workers.accountNone")} action={places.accounts && { label: t("workers.openAccounts"), run: places.accounts }} />}
      {unknown && <Hint text={t("workers.accountGone", { account: accountId })} action={null} />}
      {agent?.executor === false && <Hint text={t("workers.accountLacksHint", { account: agent.accountId })} action={places.roles && { label: t("workers.openRoles"), run: places.roles }} />}
    </div>
  );
}

function Hint({ text, action }: { text: string; action: { label: string; run: () => void } | null }) {
  return (
    <Alert variant="warning" role="note" data-worker-account-hint><TriangleAlert aria-hidden /><AlertDescription className="grid justify-items-start gap-2">
      <span className="wrap-anywhere">{text}</span>
      {action && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "text-foreground")} onClick={action.run}><UserCog aria-hidden />{action.label}</Button>}
    </AlertDescription></Alert>
  );
}

function Note({ id, problem, announced = false, children }: {
  id: string;
  problem: string | null;
  /** The field has nothing that takes the focus, so the problem is not read out with it. */
  announced?: boolean;
  children: ReactNode;
}) {
  return <p id={id} className={cn("max-w-prose text-xs", problem === null ? "text-muted-foreground" : "text-destructive")}>{problem !== null && announced ? <span role="alert">{problem}</span> : problem ?? children}</p>;
}

function Field({ label, htmlFor, problem, announced = false, noteId, hint, children }: { label: string; htmlFor?: string; problem: string | null; announced?: boolean; noteId: string; hint: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1.5">
      {htmlFor === undefined ? <p className="text-sm font-medium">{label}</p> : <Label htmlFor={htmlFor}>{label}</Label>}
      {children}
      <Note id={noteId} problem={problem} announced={announced}>{hint}</Note>
    </div>
  );
}

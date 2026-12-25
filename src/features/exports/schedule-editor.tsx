"use client";

import { CalendarClock, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";

import { Combobox } from "@/components/combobox";
import { FieldDiffView } from "@/components/diff-view";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatInterval } from "@/features/backups/backup-model";
import { Busy, FailureNotice, FormActions } from "@/features/configuration/section-parts";
import { useLeave, useUnsavedChanges } from "@/features/navigation/unsaved-changes";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { USER_BACKUP_MAX_INTERVAL_SECONDS } from "@/shared/contracts/user-backup-operations";
import type { UserScheduleDto } from "@/shared/contracts/user-backup-results";
import {
  cadence, changedFields, draftInterval, draftOf, draftProblems, draftSettings, FIELD_KEYS, INTERVAL_PRESETS, INTERVAL_UNITS, minimumInterval, newDraft, overlaps, rebaseDraft, retentionLimits, settingsRecord,
  type DraftProblem, type ExportsOverview, type IntervalPreset, type IntervalUnit, type ScheduleDraft, type ScheduleSave,
} from "./exports-model";
import { ExportsFailure, unsettled, type ExportsSession } from "./use-exports-session";

const PRESETS = Object.keys(INTERVAL_PRESETS) as IntervalPreset[];
const UNITS = Object.keys(INTERVAL_UNITS) as IntervalUnit[];
/** The controller holds another version than the one the draft started from. */
const CHANGED: ReadonlySet<string | null> = new Set(["user_backup_changed", "resource_changed"]);

/**
 * Adds a schedule, or changes one. What the operator allows stands beside each field. When someone saved the schedule
 * meanwhile, the draft stays and can be put on top. After an unclear answer the form is locked: only the same save can
 * settle it, and another one could add a second schedule, which nobody can delete.
 */
export function ScheduleEditor({ session, overview, schedule, now, projectName, notify, onSaved, onClose, onStale }: {
  session: ExportsSession;
  /** The last read: it brings the newest version of the schedule and the operator's limits. */
  overview: ExportsOverview;
  /** The schedule as the edit started; null for a new one. */
  schedule: UserScheduleDto | null;
  now: number;
  projectName: (projectId: string) => string;
  notify: (message: string) => void;
  onSaved: () => void;
  onClose: () => void;
  onStale: () => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const [base, setBase] = useState(schedule);
  const [start, setStart] = useState<ScheduleDraft>(() => (schedule ? draftOf(schedule) : newDraft(overview)));
  const [draft, setDraft] = useState(start);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** The save whose outcome is open. */
  const [open, setOpen] = useState<ScheduleSave | null>(null);
  const [comparing, setComparing] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const projectTrigger = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { heading.current?.focus(); }, [comparing]);

  const { policy, projects, targets, busy } = overview;
  const problems = draftProblems(draft, overview);
  const changed = changedFields(start, draft);
  const stored = base === null ? null : overview.schedules.find(({ scheduleId }) => scheduleId === base.scheduleId) ?? null;
  const theirs = base !== null && stored !== null && stored.version > base.version && open === null ? stored : null;
  const resumes = base !== null && base.enabled && base.suspended !== null;
  const locked = saving || open !== null;
  useUnsavedChanges(changed.length > 0 || open !== null, onClose);
  const leave = useLeave();

  const change = (part: Partial<ScheduleDraft>) => { setDraft(current => ({ ...current, ...part })); setFailure(null); };
  const send = async (input: ScheduleSave) => {
    setSaving(true);
    setFailure(null);
    try {
      await session.write("user_backup.save", input);
      setOpen(null);
      notify(t(base === null ? "exports.saved.new" : input.enabled ? "exports.saved.on" : "exports.saved.changed", { project: projectName(input.projectId) }));
      if (mounted.current) onSaved(); else onStale();
    } catch (cause) {
      if (!(cause instanceof ExportsFailure)) throw cause;
      setOpen(unsettled(cause) ? input : null);
      setFailure(cause.message);
      if (CHANGED.has(cause.reason) && !unsettled(cause)) setComparing(true);
      onStale();
    } finally {
      setSaving(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    if (open !== null) { void send(open); return; }
    if (problems.length > 0) {
      if (problems[0] === "project") projectTrigger.current?.focus();
      else document.getElementById(`${id}-${FIELD_OF[problems[0]!]}`)?.focus();
      return;
    }
    void send({ ...draftSettings(draft, base?.enabled ?? true), ...(base === null ? {} : { scheduleId: base.scheduleId, expectedVersion: base.version }) });
  };

  const title = <h2 ref={heading} id={`${id}-heading`} tabIndex={-1} className="text-lg font-semibold wrap-anywhere outline-none">{base === null ? t("exports.new") : t("exports.editing", { project: projectName(base.projectId) })}</h2>;

  if (comparing && theirs !== null && base !== null) {
    const both = overlaps(draft, start, draftOf(theirs));
    const record = (value: UserScheduleDto) => settingsRecord(value, projectName, t, locale);
    return (
      <section aria-labelledby={`${id}-heading`} className="grid min-w-0 max-w-3xl content-start gap-4" data-export-conflict>
        {title}
        <Alert variant="warning"><TriangleAlert aria-hidden /><AlertTitle>{t("exports.conflict.meanwhile")}</AlertTitle><AlertDescription>{t("exports.conflict.kept")}</AlertDescription></Alert>
        <FieldDiffView label={t("exports.conflict.theirs")} beforeLabel={t("exports.conflict.before")} afterLabel={t("exports.conflict.now")} before={record(base)} after={record(theirs)} fieldLabel={name => t(FIELD_KEYS[name as keyof typeof FIELD_KEYS])} />
        {both.length > 0 && <p className="max-w-prose text-sm" data-export-overlap>{t("exports.conflict.both", { fields: both.map(field => t(FIELD_KEYS[field])).join(", ") })}</p>}
        <FormActions>
          <Button type="button" variant="ghost" onClick={() => leave(onClose)}>{t("exports.conflict.discard")}</Button>
          <Button type="button" onClick={() => {
            const next = draftOf(theirs);
            setDraft(rebaseDraft(draft, start, next));
            setStart(next);
            setBase(theirs);
            setFailure(null);
            setComparing(false);
          }}>{t("exports.conflict.apply")}</Button>
        </FormActions>
      </section>
    );
  }

  const seconds = draftInterval(draft);
  const least = minimumInterval(policy);
  const limits = retentionLimits(policy);
  const problem = (...names: DraftProblem[]) => names.find(name => problems.includes(name)) ?? null;
  const intervalProblem = problem("interval", "intervalShort", "intervalLong");
  const moved = base !== null && (draft.projectId !== base.projectId || draft.targetId !== base.targetId);
  const enabled = base?.enabled ?? true;
  const first = seconds === null ? null : new Date(now + seconds * 1_000).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });

  return (
    <form aria-labelledby={`${id}-heading`} className="grid min-w-0 max-w-3xl content-start gap-6" onSubmit={submit} noValidate data-export-editor={base?.scheduleId ?? "new"}>
      <div className="grid gap-1">
        {title}
        {base === null && <p className="max-w-prose text-sm text-muted-foreground">{t("exports.newHint")}</p>}
      </div>
      {theirs !== null && (
        <Alert variant="warning"><TriangleAlert aria-hidden /><AlertDescription className="flex flex-wrap items-center gap-2">
          <span>{t("exports.conflict.meanwhile")}</span>
          <Button type="button" variant="outline" size="sm" className="text-foreground" onClick={() => setComparing(true)}>{t("exports.conflict.look")}</Button>
        </AlertDescription></Alert>
      )}

      <div className="grid min-w-0 gap-5 rounded-lg border p-4 sm:p-5">
        <Field label={t("exports.field.what")} note={problem("project") && t("exports.problem.project")} noteId={`${id}-project-note`} hint={t("exports.whatHint")}>
          {projects.length === 1 && draft.projectId === projects[0]!.projectId ? <p className="text-sm font-medium wrap-anywhere">{projects[0]!.name}</p> : (
            <Combobox label={t("exports.field.project")} value={draft.projectId} placeholder={projectName(draft.projectId) || t("exports.chooseProject")} disabled={locked}
              items={projects.map(({ projectId, name }) => ({ value: projectId, label: name }))} onValueChange={projectId => change({ projectId })} triggerRef={projectTrigger} className="sm:max-w-full" />
          )}
        </Field>

        <fieldset disabled={locked} className="grid min-w-0 gap-2" aria-describedby={`${id}-interval-note`}>
          <legend className="mb-2 text-sm font-medium">{t("exports.field.interval")}</legend>
          <div className="flex flex-wrap gap-2">
            {[...PRESETS, "custom" as const].map(name => {
              const short = name !== "custom" && INTERVAL_PRESETS[name] < least;
              return (
                <label key={name} className={cn(
                  "relative inline-flex h-9 cursor-pointer items-center rounded-lg border bg-background px-3 text-sm font-medium transition-colors hover:bg-muted has-checked:border-primary has-checked:bg-primary has-checked:text-primary-foreground has-focus-visible:ring-3 has-focus-visible:ring-ring/50 has-disabled:cursor-not-allowed has-disabled:opacity-50 dark:bg-input/30",
                )}>
                  <input type="radio" className="absolute inset-0 cursor-[inherit] appearance-none rounded-lg outline-none" name={`${id}-every`} value={name} checked={draft.every === name} disabled={short}
                    id={draft.every === name && name !== "custom" ? `${id}-interval` : undefined} onChange={() => change({ every: name })} />
                  {t(`exports.every.${name}`)}
                </label>
              );
            })}
          </div>
          {draft.every === "custom" && (
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor={`${id}-interval`} className="font-normal">{t("exports.custom.every")}</Label>
              <Input id={`${id}-interval`} inputMode="decimal" className="w-20" value={draft.amount} maxLength={12} aria-invalid={intervalProblem !== null || undefined} aria-describedby={`${id}-interval-note`} autoComplete="off" onChange={event => change({ amount: event.target.value })} />
              <Select value={draft.unit} disabled={locked} onValueChange={unit => change({ unit: unit as IntervalUnit })}>
                <SelectTrigger aria-label={t("exports.custom.unit")}><SelectValue /></SelectTrigger>
                <SelectContent>{UNITS.map(unit => <SelectItem key={unit} value={unit}>{t(`exports.unit.${unit}`)}</SelectItem>)}</SelectContent>
              </Select>
            </div>
          )}
          <Note id={`${id}-interval-note`} problem={intervalProblem === null ? null : t(intervalProblem === "interval" ? "exports.problem.interval" : intervalProblem === "intervalShort" ? "exports.problem.intervalShort" : "exports.problem.intervalLong", { least: cadence(least, t, locale), most: formatInterval(locale, USER_BACKUP_MAX_INTERVAL_SECONDS, "long") })}>
            {t("exports.intervalHint", { least: cadence(least, t, locale) })}
          </Note>
        </fieldset>

        {(targets.length > 1 || problem("target") !== null) && (
          <Field label={t("exports.field.target")} htmlFor={`${id}-target`} note={problem("target") && t("exports.problem.target", { target: draft.targetId })} noteId={`${id}-target-note`} hint={t("exports.targetHint")}>
            <Select value={targets.includes(draft.targetId) ? draft.targetId : ""} disabled={locked} onValueChange={targetId => change({ targetId })}>
              <SelectTrigger id={`${id}-target`} aria-describedby={`${id}-target-note`} aria-invalid={problem("target") !== null || undefined} className="w-full sm:w-64"><SelectValue placeholder={t("exports.chooseTarget")} /></SelectTrigger>
              <SelectContent>{targets.map(target => <SelectItem key={target} value={target}>{target}</SelectItem>)}</SelectContent>
            </Select>
          </Field>
        )}

        <fieldset disabled={locked} className="grid min-w-0 gap-3 sm:grid-cols-2">
          <legend className="mb-2 text-sm font-medium">{t("exports.field.retention")}</legend>
          {(["retainCount", "retainDays"] as const).map(name => (
            <div key={name} className="grid min-w-0 content-start gap-1.5">
              <Label htmlFor={`${id}-${name}`} className="font-normal">{t(FIELD_KEYS[name])}</Label>
              <Input id={`${id}-${name}`} inputMode="numeric" className="w-28" value={draft[name]} maxLength={6} autoComplete="off" aria-invalid={problem(name) !== null || undefined} aria-describedby={`${id}-${name}-note`} onChange={event => change({ [name]: event.target.value })} />
              <Note id={`${id}-${name}-note`} problem={problem(name) && t("exports.problem.range", { most: limits[name] })}>{t("exports.upTo", { most: limits[name] })}</Note>
            </div>
          ))}
          <p className="text-xs text-muted-foreground sm:col-span-2">{t("exports.retentionHint")}</p>
        </fieldset>
      </div>

      {moved && <Alert role="note" data-export-moved><TriangleAlert aria-hidden /><AlertDescription className="max-w-prose">{t("exports.moved", { project: projectName(base.projectId), target: base.targetId })}</AlertDescription></Alert>}
      <p className="flex max-w-prose items-start gap-2 text-sm" data-export-summary>
        <CalendarClock aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span>{!enabled ? t("exports.summary.off") : first === null || problems.length > 0 ? t("exports.summary.incomplete") : `${resumes ? `${t("exports.summary.resumes")} ` : ""}${t("exports.summary.first", { time: first, interval: cadence(seconds!, t, locale) })}`}</span>
      </p>
      <FailureNotice message={failure} />
      {busy && !saving && <p className="text-sm text-muted-foreground">{t("exports.reason.busy")}</p>}
      <FormActions>
        {base !== null && changed.length === 0 && !resumes && <p className="mr-auto text-sm text-muted-foreground">{t("exports.nothingChanged")}</p>}
        <Button type="button" variant="ghost" disabled={saving} onClick={() => leave(onClose)}>{t("common.cancel")}</Button>
        <Button type="submit" disabled={saving || (open === null && base !== null && changed.length === 0 && !resumes)} data-export-save>
          {saving && <Busy />}{t(open !== null ? "exports.sendAgain" : base === null ? "exports.create" : resumes ? "exports.saveAndResume" : "exports.save")}
        </Button>
      </FormActions>
    </form>
  );
}

/** The end of the ID of the control a problem sends the focus to; the choice of a project has a ref. */
const FIELD_OF: Readonly<Record<Exclude<DraftProblem, "project">, string>> = {
  target: "target", interval: "interval", intervalShort: "interval", intervalLong: "interval", retainCount: "retainCount", retainDays: "retainDays",
};

function Note({ id, problem, children }: { id: string; problem: string | null; children: ReactNode }) {
  return <p id={id} className={cn("max-w-prose text-xs", problem === null ? "text-muted-foreground" : "text-destructive")}>{problem ?? children}</p>;
}

function Field({ label, htmlFor, note, noteId, hint, children }: { label: string; htmlFor?: string; note: string | null; noteId: string; hint: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 justify-items-start gap-1.5">
      {htmlFor === undefined ? <p className="text-sm font-medium">{label}</p> : <Label htmlFor={htmlFor}>{label}</Label>}
      {children}
      <Note id={noteId} problem={note}>{hint}</Note>
    </div>
  );
}

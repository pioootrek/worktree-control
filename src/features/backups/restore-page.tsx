"use client";

import { Archive, ArrowLeft, CircleAlert, CircleCheck, CircleHelp, Database, KeyRound, LoaderCircle, Power, RotateCcw, ServerOff, TriangleAlert, Unplug, type LucideIcon } from "lucide-react";
import { useId, useState, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Value } from "@/components/value";
import { Busy } from "@/features/configuration/section-parts";
import { Figures } from "@/features/system/disclosure";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { RestoreJobDto } from "@/shared/contracts/backup-results";
import { countForm, restoreEnded, type BackupEntry, type SessionMode } from "./backup-model";
import { openText } from "./backup-texts";
import type { Contact } from "./contact";
import { Command, CopyDate, Elapsed, useMoment } from "./parts";
import type { CopyCheck } from "./use-check";
import type { Tracked } from "./use-tracked";
import { WayBack } from "./way-back";

function Heading({ title, onBack }: { title: string; onBack: (() => void) | null }) {
  const { t } = useI18n();
  return (
    <div className="grid justify-items-start gap-2">
      {onBack && <Button type="button" variant="ghost" size="sm" className="-ml-2.5" onClick={onBack} data-restore-back><ArrowLeft aria-hidden />{t("backups.restore.back")}</Button>}
      <h2 tabIndex={-1} className="text-xl font-semibold text-balance outline-none" data-restore-heading>{title}</h2>
    </div>
  );
}

/** The one button that replaces everything: filled, and with a text of enough contrast in both themes. */
const SOLID = "bg-destructive text-white hover:bg-[color-mix(in_oklch,var(--destructive),black_12%)] dark:bg-destructive dark:text-background dark:hover:bg-[color-mix(in_oklch,var(--destructive),black_12%)]";
const EFFECTS = [["replaces", Database], ["stops", Power], ["revokes", KeyRound], ["waits", ServerOff]] as const;

/** One copy before it is restored: what comes back, what is lost, what happens to the installation and how to get it going again. */
export function RestoreDecision({ copy, newer, now, mode, check, allowed, current, refusal, onCheck, onRestore, onBack }: {
  copy: BackupEntry;
  /** How many good copies are newer than this one. */
  newer: number;
  now: number;
  mode: SessionMode;
  /** The check of this copy; null before it starts, and once the controller refused the copy it had passed. */
  check: CopyCheck | null;
  /** Whether the operator allows a restore from here. */
  allowed: boolean;
  /** Offers a copy of the present state first; null when none can be made here. */
  current: ReactNode;
  /** Why the controller refused the restore that was confirmed last. */
  refusal: string | null;
  onCheck: () => void;
  onRestore: () => void;
  onBack: () => void;
}) {
  const { t, locale } = useI18n();
  const moment = useMoment();
  const id = useId();
  const [lossSeen, setLossSeen] = useState(false);
  const [hostReady, setHostReady] = useState(false);
  const date = moment(copy.createdAt);
  const passed = check?.phase === "passed" ? check.result : null;
  const unread = check?.phase === "running" ? "…" : "—";
  const missing = passed === null ? "check" : !lossSeen || !hostReady ? "confirm" : null;
  return (
    <div className="@container grid min-w-0 gap-6" data-restore-page={copy.id}>
      <Heading title={t(allowed ? "backups.restore.title" : "backups.check.title", { date })} onBack={onBack} />
      <div className="grid min-w-0 gap-6 @5xl:grid-cols-[minmax(0,1fr)_22rem] @5xl:items-start">
        <div className="grid min-w-0 gap-6">
          <section aria-labelledby={`${id}-holds`} className="grid min-w-0 gap-3">
            <h3 id={`${id}-holds`} className="font-semibold">{t("backups.holds")}</h3>
            <Figures items={[
              { label: t("backups.holds.date"), value: <CopyDate at={copy.createdAt} now={now} /> },
              { label: t("backups.holds.size"), value: formatBytes(copy.sizeBytes) ?? t("backups.sizeUnknown") },
              { label: t("backups.holds.version"), value: passed ? passed.applicationVersion : unread, ...(passed ? { note: t("backups.holds.schema", { version: passed.schemaVersion }) } : {}) },
              { label: t("backups.holds.attachments"), value: passed ? passed.attachments : unread },
            ]} />
            <Value kind="id" value={copy.id} label={t("backups.holds.id")} />
          </section>

          <section aria-labelledby={`${id}-loses`} className="grid min-w-0 gap-3 rounded-lg border border-warning-foreground/25 bg-warning p-3 sm:p-4">
            <h3 id={`${id}-loses`} className="flex items-center gap-2 font-semibold text-warning-foreground"><TriangleAlert aria-hidden className="size-4 shrink-0" />{t("backups.loses", { date })}</h3>
            <p className="max-w-prose text-sm">{t("backups.loses.what")}{newer > 0 && ` ${t(`backups.loses.newer.${countForm(locale, newer)}`, { count: newer })}`}</p>
            {allowed && current}
          </section>

          <section aria-labelledby={`${id}-effects`} className="grid min-w-0 gap-3">
            <h3 id={`${id}-effects`} className="font-semibold">{t("backups.effects")}</h3>
            <ul className="grid min-w-0 gap-x-6 gap-y-4 @xl:grid-cols-2">
              {EFFECTS.map(([effect, Icon]) => (
                <li key={effect} className="flex min-w-0 gap-3 text-sm">
                  <span aria-hidden className="grid size-8 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"><Icon className="size-4" /></span>
                  <div className="min-w-0"><p className="font-medium">{t(`backups.effect.${effect}`)}</p><p className="text-pretty text-muted-foreground">{t(`backups.effect.${effect}.what`)}</p></div>
                </li>
              ))}
            </ul>
          </section>
          <WayBack mode={mode} />
        </div>

        <section aria-labelledby={`${id}-decide`} className="grid min-w-0 gap-4 rounded-xl border bg-card p-4 @5xl:sticky @5xl:top-18" data-restore-decision>
          <h3 id={`${id}-decide`} className="font-semibold">{t(allowed ? "backups.decide" : "backups.check.result")}</h3>
          <CheckState check={check} onCheck={onCheck} />
          {allowed ? <>
            <Confirmation id={`${id}-loss`} checked={lossSeen} onChange={setLossSeen}>{t("backups.confirm.loss", { date })}</Confirmation>
            <Confirmation id={`${id}-host`} checked={hostReady} onChange={setHostReady}>{t("backups.confirm.host")}</Confirmation>
            {refusal !== null && <Alert variant="destructive" data-restore-refused><CircleAlert aria-hidden /><AlertTitle>{t("backups.restore.refused")}</AlertTitle><AlertDescription>{refusal}</AlertDescription></Alert>}
            <div className="grid gap-1.5">
              <Button type="button" variant="destructive" className={cn(SOLID, "h-auto min-h-10 max-w-full py-2 whitespace-normal")} disabled={missing !== null} aria-describedby={missing === null ? undefined : `${id}-missing`} onClick={onRestore} data-restore-confirm><RotateCcw aria-hidden /><span className="min-w-0">{t("backups.restore.confirm")}</span></Button>
              {missing !== null && <p id={`${id}-missing`} className="text-xs text-muted-foreground">{t(`backups.missing.${missing}`)}</p>}
            </div>
          </> : (
            <div className="grid min-w-0 gap-2 text-sm" data-restore-not-allowed>
              <p>{t("backups.restore.notAllowed")}</p>
              <Command value={`worktree-control backup restore ${copy.id} --confirm replace-entire-installation`} />
              <p className="text-xs text-muted-foreground">{t("backups.restore.allowHow")}</p>
              <Command value="--backup-ui-actions create,restore" label={t("backups.copyOptions")} />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function Confirmation({ id, checked, onChange, children }: { id: string; checked: boolean; onChange: (checked: boolean) => void; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2.5">
      <Checkbox id={id} className="mt-0.5" checked={checked} onCheckedChange={next => onChange(next === true)} />
      <Label htmlFor={id} className="leading-5 font-normal text-pretty">{children}</Label>
    </div>
  );
}

function CheckState({ check, onCheck }: { check: CopyCheck | null; onCheck: () => void }) {
  const { t } = useI18n();
  return (
    <div role="status" className="grid gap-2 text-sm" data-restore-check={check?.phase ?? "none"}>
      {check?.phase === "running" && <div className="flex items-start gap-2"><LoaderCircle aria-hidden className="mt-0.5 size-4 shrink-0 animate-spin motion-reduce:animate-none" /><p className="min-w-0 flex-1 text-pretty"><span className="font-medium">{t("backups.checking")}</span> <span className="text-muted-foreground">{t("backups.checking.leave")}</span></p><Elapsed since={check.startedAt} /></div>}
      {check?.phase === "passed" && <p className="flex items-start gap-2"><CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-success-foreground" /><span className="min-w-0 text-pretty">{t("backups.checked")}</span></p>}
      {check?.phase === "failed" && <>
        <p className="flex items-start gap-2"><CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" /><span className="min-w-0"><span className="font-medium">{t("backups.checkFailed")}</span> {check.failure.message}</span></p>
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={onCheck}><RotateCcw aria-hidden />{t("backups.checkAgain")}</Button>
      </>}
      {check === null && <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={onCheck}><RotateCcw aria-hidden />{t("backups.checkAgain")}</Button>}
    </div>
  );
}

const STAGES = ["accepted", "stopping", "replacing", "host"] as const;
type Stage = (typeof STAGES)[number];

/** How far the restore is. Once the controller has stopped nobody can tell, so what follows is said as expected and not as seen; behind a proxy that holds for the stop too. */
function stageOf(job: RestoreJobDto, contact: Contact): { at: number; seen: boolean } {
  if (contact === "lost") return { at: 2, seen: false };
  return { at: job.state === "requested" || job.state === "maintenance" ? 1 : 2, seen: contact !== "gateway" };
}

/** A restore that has been confirmed: on its way, unanswered or accepted. It needs nothing from the controller, which stops meanwhile. */
export function RestoreProgress({ tracked, mode, onSendAgain, onDismiss, onBack }: {
  tracked: Exclude<Tracked<"restore">, { phase: "refused" }>;
  mode: SessionMode;
  onSendAgain: () => void;
  /** Ends a request that came to its end or never began. */
  onDismiss: () => void;
  /** Null while there is nothing to go back to. */
  onBack: (() => void) | null;
}) {
  const { t } = useI18n();
  const moment = useMoment();
  const date = moment(tracked.request.copy!.createdAt);
  const ended = tracked.phase === "accepted" && restoreEnded(tracked.job) ? tracked.job.state : null;
  const absent = tracked.phase === "open" && tracked.answer === "absent";
  const lost = tracked.phase === "accepted" && tracked.contact === "lost";
  /** A proxy answers in its place. That is how the stop looks behind one, but nobody saw the controller stop. */
  const gateway = tracked.phase === "accepted" && tracked.contact === "gateway";
  const unclear = tracked.phase === "accepted" && ended === null && tracked.contact === "unclear" ? tracked : null;
  const again = (variant: "destructive" | "outline") => <Button type="button" variant={variant} size="sm" className="h-auto min-h-7 max-w-full shrink whitespace-normal" onClick={onSendAgain}><RotateCcw aria-hidden />{t("backups.sendAgain")}</Button>;
  return (
    <div className="@container grid min-w-0 gap-6" data-restore-progress={tracked.phase}>
      <Heading title={t(ended === "verified" ? "backups.restore.verified" : ended === "failed" ? "backups.restore.failed" : ended === "interrupted" ? "backups.restore.interrupted" : "backups.restore.going", { date })} onBack={onBack} />
      <div role="status" className="grid min-w-0 gap-4">
        {tracked.phase === "sending" && (
          <Notice icon={LoaderCircle} spin title={t("backups.sending.title")} aside={<Elapsed since={tracked.request.sentAt} />}>{t("backups.sending.what")}</Notice>
        )}
        {tracked.phase === "open" && (absent || tracked.answer === "missing"
          ? <Notice icon={CircleHelp} tone="attention" title={t(absent ? "backups.restore.absent" : "backups.restore.missing")}
              aside={absent ? <>{again("destructive")}<Button type="button" variant="outline" size="sm" onClick={onDismiss}>{t("backups.restore.leaveIt")}</Button></> : !tracked.spent && again("outline")}>{openText("restore", tracked, t)}</Notice>
          : <Notice icon={tracked.answer === "silent" ? Unplug : CircleHelp} tone="attention" title={t("backups.restore.open")}>{openText("restore", tracked, t)}</Notice>)}
        {tracked.phase === "accepted" && ended === null && !unclear && <>
          {gateway ? <Notice icon={Unplug} title={t("backups.going.gateway")}>{t("backups.going.gatewayWhat")}</Notice>
            : <Notice icon={lost ? Unplug : LoaderCircle} spin={!lost} tone={lost ? "good" : "idle"} title={t(lost ? "backups.going.silent" : "backups.going.title")}>{t(lost ? "backups.going.silentWhat" : "backups.going.what")}</Notice>}
          <Stages {...stageOf(tracked.job, tracked.contact)} />
        </>}
        {unclear && <>
          <Notice icon={CircleHelp} tone="attention" title={t("backups.going.unclear")}>{t("backups.going.unclearWhat")}{unclear.trouble !== null && ` ${unclear.trouble}`}</Notice>
          <div className="grid min-w-0 gap-2 text-sm" data-restore-inspect>
            <p className="max-w-prose">{t("backups.going.askRunning")}</p>
            <Command className="max-w-3xl" value={`worktree-control backup status ${unclear.job.operationId}`} />
            <p className="max-w-prose">{t("backups.going.askStopped")}</p>
            <Command className="max-w-3xl" value="worktree-control auth fence inspect" />
          </div>
        </>}
        {ended === "verified" && <Notice icon={CircleCheck} tone="good" title={t("backups.restore.verifiedShort")}>{t("backups.restore.verifiedHint")}</Notice>}
        {ended === "failed" && <Notice icon={CircleAlert} tone="problem" title={t("backups.restore.failedShort")}>{t("backups.restore.failedHint")}</Notice>}
        {ended === "interrupted" && <Notice icon={TriangleAlert} tone="attention" title={t("backups.restore.interruptedShort")}>{t("backups.restore.interruptedHint")}</Notice>}
      </div>
      {/* A controller that tells the end of a restore runs again: the commands are done with, and would stop it. */}
      {!absent && ended === null && <WayBack mode={mode} />}
      {ended !== null && <Button type="button" variant="outline" className="justify-self-start" onClick={onDismiss} data-restore-close>{t("backups.restore.close")}</Button>}
    </div>
  );
}

const TONES = {
  idle: "bg-card [&>svg]:text-muted-foreground", good: "border-success-foreground/25 bg-success [&>svg]:text-success-foreground",
  attention: "border-warning-foreground/25 bg-warning [&>svg]:text-warning-foreground", problem: "border-destructive/40 bg-card [&>svg]:text-destructive",
} as const;

function Notice({ icon: Icon, spin = false, tone = "idle", title, aside, children }: { icon: LucideIcon; spin?: boolean; tone?: keyof typeof TONES; title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <div className={cn("flex min-w-0 flex-wrap items-start gap-x-3 gap-y-3 rounded-xl border p-4", TONES[tone])} data-restore-notice={tone}>
      <Icon aria-hidden className={cn("mt-0.5 size-5 shrink-0", spin && "animate-spin motion-reduce:animate-none")} />
      <div className="grid min-w-0 grow basis-56 gap-1"><p className="font-medium text-pretty">{title}</p><p className="max-w-prose text-sm text-pretty">{children}</p></div>
      {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
    </div>
  );
}

function Stages({ at, seen }: { at: number; seen: boolean }) {
  const { t } = useI18n();
  return (
    <ol className="grid min-w-0 gap-3 @2xl:grid-cols-4" data-restore-stage={STAGES[at]}>
      {STAGES.map((stage: Stage, index) => {
        const state = index < at ? "done" : index === at ? "now" : "next";
        return (
          <li key={stage} className={cn("grid min-w-0 gap-1 border-t-2 pt-2 text-sm", state === "next" ? "border-border text-muted-foreground" : "border-success-foreground")} aria-current={state === "now" ? "step" : undefined}>
            <p className="flex items-center gap-1.5 font-medium">{state === "done" ? <CircleCheck aria-hidden className="size-4 shrink-0 text-success-foreground" /> : state === "now" && seen ? <LoaderCircle aria-hidden className="size-4 shrink-0 animate-spin motion-reduce:animate-none" /> : null}{t(`backups.stage.${stage}`)}</p>
            <p className="text-xs text-pretty text-muted-foreground">{t(`backups.stage.${stage}.what`)}</p>
          </li>
        );
      })}
    </ol>
  );
}

/** Offers a copy of the present state before it is replaced, and follows it in place. */
export function CurrentFirst({ running, made, onCreate }: { running: boolean; /** The moment of the copy made since this page was opened. */ made: string | null; onCreate: () => void }) {
  const { t } = useI18n();
  const moment = useMoment();
  if (made !== null) return <p className="flex items-start gap-2 text-sm" data-current-first="made"><CircleCheck aria-hidden className="mt-0.5 size-4 shrink-0 text-success-foreground" /><span className="min-w-0 text-pretty">{t("backups.currentFirst.made", { when: moment(made) })}</span></p>;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 text-sm" data-current-first={running ? "running" : "offer"}>
      <p className="min-w-0 grow basis-56 text-pretty">{t(running ? "backups.currentFirst.running" : "backups.currentFirst")}</p>
      <Button type="button" variant="outline" size="sm" className="h-auto min-h-7 max-w-full shrink whitespace-normal" aria-disabled={running || undefined} onClick={() => { if (!running) onCreate(); }}>{running ? <Busy /> : <Archive aria-hidden />}{t("backups.currentFirst.create")}</Button>
    </div>
  );
}

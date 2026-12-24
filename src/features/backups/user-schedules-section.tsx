"use client";

import { Download, KeyRound, Plus, RefreshCw, RotateCcw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Value } from "@/components/value";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import { readStoredValue, removeStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { userScheduleMutationKey, userScheduleCommandSchema, type UserSchedule, type UserScheduleCommand, type UserScheduleInput, type UserScheduleOverview } from "@/shared/contracts/user-backups";

import { formatInterval } from "./backup-model";

const requestStorageName = "user-schedule-request";
const tokenStorageName = "user-schedule-token";
function uuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6]! & 15) | 64; bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
class RequestError extends Error { constructor(readonly code: string, readonly status: number) { super(code); } }
async function request<T>(token: string, input?: UserScheduleCommand): Promise<T> {
  const response = await fetch("/api/user-backups", { method: input ? "POST" : "GET", cache: "no-store", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, ...(input ? { body: JSON.stringify(input) } : {}) });
  const body = await response.json(); if (!response.ok) throw new RequestError(body.code, response.status); return body as T;
}
const configuration = (schedule: UserSchedule): UserScheduleInput => ({ projectId: schedule.projectId, scope: schedule.scope, targetId: schedule.targetId, enabled: schedule.enabled, intervalSeconds: schedule.intervalSeconds, retainCount: schedule.retainCount, retainDays: schedule.retainDays });

const focusNode = (node: HTMLElement | null) => { node?.focus(); };

/**
 * The signed-in agent's own export schedules, or the form that connects its credential.
 *
 * `restore` is true only while an installation session is active. Until then (while the dashboard
 * loads or shows the sign-in form) neither the scoped `initialToken` nor the stored schedule
 * credential is offered or sent; only a credential typed into this form is. When the session
 * becomes active with the form still open, the saved credential is restored unless one was
 * connected meanwhile. Storage is left as it is either way.
 */
export function UserSchedulesSection({ token: initialToken, restore }: { token: string; restore: boolean }) {
  const { t } = useI18n();
  const [token, setToken] = useState(restore && initialToken.startsWith("wts_") ? initialToken : "");
  const [draftToken, setDraftToken] = useState("");
  /** The user connected or disconnected here, so the focus follows to what replaced the pressed button. */
  const [switched, setSwitched] = useState(false);
  const credentialId = useId();
  useEffect(() => {
    if (!restore) return;
    const frame = requestAnimationFrame(() => {
      if (initialToken.startsWith("wts_")) { setToken(current => current || initialToken); return; }
      try { const stored = readStoredValue(sessionStorage, tokenStorageName); if (stored?.startsWith("wts_")) setToken(current => current || stored); } catch { /* A credential can still be supplied without persistence. */ }
    });
    return () => cancelAnimationFrame(frame);
  }, [initialToken, restore]);
  const connect = () => {
    const value = draftToken.trim();
    if (!value) return;
    try { writeStoredValue(sessionStorage, tokenStorageName, value); } catch { /* The credential still serves this session. */ }
    setToken(value); setDraftToken(""); setSwitched(true);
  };
  const disconnect = () => {
    try { removeStoredValue(sessionStorage, tokenStorageName); } catch { /* Nothing was stored. */ }
    setToken(""); setDraftToken(""); setSwitched(true);
  };
  // The panel unmounts on disconnect and a connected credential is never replaced, so it needs no credential key.
  if (token) return <UserSchedulesPanel token={token} takeFocus={switched} disconnect={disconnect} />;
  return (
    <form className="grid max-w-md gap-2 text-sm" onSubmit={event => { event.preventDefault(); connect(); }}>
      <Label htmlFor={credentialId}>{t("userBackups.credential")}</Label>
      <Input ref={switched ? focusNode : undefined} id={credentialId} type="password" autoComplete="off" required aria-describedby={`${credentialId}-help`}
        value={draftToken} onChange={event => setDraftToken(event.target.value)} />
      <p id={`${credentialId}-help`} className="text-xs text-muted-foreground">{t("userBackups.credentialHelp")}</p>
      <Button type="submit" className="w-fit">{t("userBackups.connect")}</Button>
    </form>
  );
}

type Draft = { id: string; version: number; configuration: UserScheduleInput };
const CONFIGURATION_FIELDS = ["projectId", "scope", "targetId", "enabled", "intervalSeconds", "retainCount", "retainDays"] as const satisfies ReadonlyArray<keyof UserScheduleInput>;
const savesDraft = (input: Draft, draft: Draft) =>
  input.id === draft.id && input.version === draft.version && CONFIGURATION_FIELDS.every(field => input.configuration[field] === draft.configuration[field]);

function UserSchedulesPanel({ token, takeFocus, disconnect }: { token: string; takeFocus: boolean; disconnect: () => void }) {
  const { t, locale } = useI18n();
  const [overview, setOverview] = useState<UserScheduleOverview | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState<Extract<UserScheduleCommand, { action: "save" }> | null>(null);
  const [pending, setPending] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const alive = useRef(true);
  const loadGeneration = useRef(0);
  const saved = useRef<Extract<UserScheduleCommand, { action: "save" }> | null>(null);
  const report = useCallback((cause: unknown) => {
    const code = cause instanceof RequestError ? cause.code : "disconnected";
    const keys = { forbidden: "userBackups.reason.forbidden", policy: "userBackups.reason.policy", limit: "userBackups.reason.limit", busy: "userBackups.reason.busy", changed: "userBackups.reason.changed", invalid: "userBackups.invalid", expired: "userBackups.expired" } as const;
    setError(t(keys[code as keyof typeof keys] ?? (code === "disconnected" ? "backups.disconnected" : "backups.failed")));
  }, [t]);
  const refresh = useCallback(async () => {
    const generation = ++loadGeneration.current;
    try {
      const data = await request<UserScheduleOverview>(token);
      if (!alive.current || generation !== loadGeneration.current) return;
      setOverview(data); setError(null);
      const input = saved.current;
      if (input) {
        // Missing or inaccessible one-request status cannot discard the available panel.
        try { await request(token, { action: "status", idempotencyKey: input.idempotencyKey }); }
        catch (cause) { if (alive.current && generation === loadGeneration.current) report(cause); }
      }
    } catch (cause) {
      if (!alive.current || generation !== loadGeneration.current) return;
      if (cause instanceof RequestError && cause.status === 403) { setOverview(null); setDraft(null); setRetry(null); }
      report(cause);
    }
  }, [token, report]);
  useEffect(() => {
    alive.current = true;
    try {
      const stored = JSON.parse(readStoredValue(sessionStorage, requestStorageName) ?? "null");
      const parsed = stored?.credential === token.slice(0, 40) ? userScheduleCommandSchema.safeParse(stored.input) : null;
      saved.current = parsed?.success && parsed.data.action === "save" ? parsed.data : null;
      setRetry(saved.current);
    } catch { saved.current = null; }
    void refresh(); return () => { alive.current = false; };
  }, [token, refresh]);
  useEffect(() => { if (takeFocus) panel.current?.focus(); }, [takeFocus]);
  const closeForm = () => { setDraft(null); panel.current?.focus(); };
  const save = async (input: Extract<UserScheduleCommand, { action: "save" }>) => {
    if (busy.current) return; busy.current = true; setPending(true); setError(null);
    try {
      const parsed = userScheduleCommandSchema.safeParse(input); if (!parsed.success) throw new RequestError("invalid", 400);
      saved.current = input; setRetry(input);
      writeStoredValue(sessionStorage, requestStorageName, JSON.stringify({ credential: token.slice(0, 40), input }));
      await request(token, input);
      // Only the form whose own values were saved closes; another schedule's request leaves the draft alone.
      if (alive.current) { if (draft && savesDraft(input, draft)) closeForm(); await refresh(); }
    } catch (cause) { if (alive.current) report(cause); }
    finally { busy.current = false; if (alive.current) setPending(false); }
  };
  const download = async (executionId: string) => {
    try {
      const data = await request(token, { action: "artifact", executionId });
      if (!alive.current) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
      const link = document.createElement("a"); link.href = url; link.download = `user-export-${executionId}.json`; link.click(); URL.revokeObjectURL(url);
    } catch (cause) { if (alive.current) report(cause); }
  };
  const edit = (schedule: UserSchedule) => setDraft({ id: schedule.id, version: schedule.version, configuration: configuration(schedule) });
  const startDraft = () => {
    if (!overview?.projects[0] || !overview.targets[0]) return;
    setDraft({ id: uuid(), version: 0, configuration: { projectId: overview.projects[0].id, targetId: overview.targets[0], scope: "knowledge-discussions", enabled: true, intervalSeconds: overview.policy.minIntervalSeconds, retainCount: overview.policy.retainCount, retainDays: overview.policy.retainDays } });
  };
  const date = (value: string | null) => value ? new Date(value).toLocaleString(locale) : t("backups.unknown");
  const artifacts = overview?.artifacts.filter(value => value.artifactAvailable) ?? [];
  const blocked = pending || Boolean(overview?.maintenance);
  return (
    <div ref={panel} tabIndex={-1} className="grid min-w-0 gap-4 text-sm outline-none">
      {error && <Alert variant="destructive"><AlertDescription className="break-words">{error}</AlertDescription></Alert>}
      <div className="flex flex-wrap gap-2">
        {overview?.policy.enabled && <Button type="button" disabled={blocked || !overview.projects.length || !overview.targets.length} onClick={startDraft}><Plus aria-hidden />{t("userBackups.create")}</Button>}
        {retry && <Button type="button" variant="outline" disabled={pending} onClick={() => void save(retry)}><RotateCcw aria-hidden />{t("backups.retry")}</Button>}
        <Button type="button" variant="outline" disabled={pending} onClick={() => void refresh()}><RefreshCw aria-hidden />{t("backups.refresh")}</Button>
        <Button type="button" variant="ghost" disabled={pending} onClick={disconnect} className="h-auto min-h-8 max-w-full text-start whitespace-normal text-muted-foreground"><KeyRound aria-hidden />{t("userBackups.disconnect")}</Button>
      </div>
      {!overview && !error && <ViewLoading shape="table" />}
      {overview && (
        <>
          {!overview.policy.enabled && <p role="status">{t("userBackups.reason.disabled")}</p>}
          {overview.maintenance && <p role="status">{t("userBackups.reason.busy")}</p>}
          {overview.policy.enabled && !overview.projects.length && <p role="status">{t("userBackups.reason.forbidden")}</p>}
          {draft && (
            <ScheduleForm key={`${draft.id}:${draft.version}`} draft={draft} overview={overview} disabled={blocked} onCancel={closeForm}
              onChange={patch => setDraft(value => value ? { ...value, configuration: { ...value.configuration, ...patch } } : null)}
              onSave={() => void save({ action: "save", ...draft, idempotencyKey: userScheduleMutationKey(overview.mutationGeneration, draft.id, draft.version, uuid()) })} />
          )}
          {overview.schedules.length === 0
            ? !draft && <ViewEmpty title={t("userBackups.empty")} description={overview.policy.enabled ? t("userBackups.emptyHelp") : undefined} />
            : (
              <ul className="divide-y border-y" aria-label={t("userBackups.title")}>
                {overview.schedules.map(schedule => (
                  <ScheduleRow key={schedule.id} schedule={schedule} project={overview.projects.find(value => value.id === schedule.projectId)?.name ?? schedule.projectId} date={date} disabled={blocked}
                    onEdit={() => edit(schedule)}
                    onToggle={() => void save({ action: "save", id: schedule.id, version: schedule.version, configuration: { ...configuration(schedule), enabled: !schedule.enabled }, idempotencyKey: userScheduleMutationKey(overview.mutationGeneration, schedule.id, schedule.version, uuid()) })} />
                ))}
              </ul>
            )}
          {artifacts.length > 0 && (
            <div className="grid gap-1">
              <h3 className="font-medium">{t("userBackups.exports")}</h3>
              <ul className="divide-y border-y" aria-label={t("userBackups.exports")}>
                {artifacts.map(value => (
                  <li key={value.executionId} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
                    <div className="min-w-0 grow basis-56"><p className="tabular-nums">{date(value.dueAt)}</p><Value kind="id" value={value.executionId} hideLabel /></div>
                    <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={() => void download(value.executionId)}><Download aria-hidden />{t("userBackups.download")}</Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="text-xs text-muted-foreground">{t("userBackups.policy", {
            interval: formatInterval(locale, overview.policy.minIntervalSeconds), count: overview.policy.maxSchedules, size: formatBytes(overview.policy.maxBytes) ?? "",
            time: formatInterval(locale, overview.policy.timeoutSeconds), queue: overview.policy.queueLimit,
          })}</p>
        </>
      )}
    </div>
  );
}

function ScheduleForm({ draft: { version, configuration }, overview, disabled, onChange, onSave, onCancel }: {
  draft: Draft;
  overview: UserScheduleOverview;
  disabled: boolean;
  onChange: (patch: Partial<UserScheduleInput>) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const number = (name: "intervalSeconds" | "retainCount" | "retainDays", label: string, min: number, max: number) => (
    <Field id={`${id}-${name}`} label={label}>
      <Input id={`${id}-${name}`} type="number" required min={min} max={max} value={configuration[name]} onChange={event => onChange({ [name]: Number(event.target.value) })} />
    </Field>
  );
  return (
    <form className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2" onSubmit={event => { event.preventDefault(); onSave(); }}>
      <h3 className="font-medium sm:col-span-2">{t(version === 0 ? "userBackups.create" : "userBackups.edit")}</h3>
      <Field id={`${id}-project`} label={t("userBackups.project")}>
        <Select value={configuration.projectId} onValueChange={projectId => onChange({ projectId })}>
          <SelectTrigger ref={focusNode} id={`${id}-project`} className="w-full min-w-0"><SelectValue /></SelectTrigger>
          <SelectContent>{overview.projects.map(project => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
      <Field id={`${id}-target`} label={t("userBackups.target")}>
        <Select value={configuration.targetId} onValueChange={targetId => onChange({ targetId })}>
          <SelectTrigger id={`${id}-target`} className="w-full min-w-0"><SelectValue /></SelectTrigger>
          <SelectContent>{overview.targets.map(target => <SelectItem key={target} value={target}>{target}</SelectItem>)}</SelectContent>
        </Select>
      </Field>
      {number("intervalSeconds", t("userBackups.interval"), overview.policy.minIntervalSeconds, 30 * 86400)}
      {number("retainCount", t("userBackups.count"), 1, overview.policy.retainCount)}
      {number("retainDays", t("userBackups.days"), 1, overview.policy.retainDays)}
      <div className="flex items-center gap-2 sm:self-end sm:pb-2">
        <Checkbox id={`${id}-enabled`} checked={configuration.enabled} onCheckedChange={checked => onChange({ enabled: checked === true })} />
        <Label htmlFor={`${id}-enabled`} className="font-normal">{t("userBackups.enabled")}</Label>
      </div>
      <div className="flex flex-wrap gap-2 sm:col-span-2">
        <Button type="submit" disabled={disabled}>{t("userBackups.save")}</Button>
        <Button type="button" variant="outline" onClick={onCancel}>{t("common.cancel")}</Button>
      </div>
    </form>
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <div className="grid min-w-0 content-start gap-1.5"><Label htmlFor={id}>{label}</Label>{children}</div>;
}

function ScheduleRow({ schedule, project, date, disabled, onEdit, onToggle }: {
  schedule: UserSchedule;
  project: string;
  date: (value: string | null) => string;
  disabled: boolean;
  onEdit: () => void;
  onToggle: () => void;
}) {
  const { t, locale } = useI18n();
  const { lastResult } = schedule;
  // The state is on the badge already, so only another reason needs its sentence.
  const reasons = [...new Set([schedule.reason, lastResult?.reason])].flatMap(reason => reason && !(reason === "disabled" && !schedule.enabled) ? [reason] : []);
  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-2 py-3">
      <div className="grid min-w-0 grow basis-64 gap-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <p className="min-w-0 font-medium break-words">{`${project} / ${schedule.targetId}`}</p>
          <Badge variant={schedule.enabled ? "secondary" : "outline"}>{t(schedule.enabled ? "userBackups.stateOn" : "userBackups.stateOff")}</Badge>
        </div>
        <p>{`${t("backups.every", { interval: formatInterval(locale, schedule.intervalSeconds) })} · ${t("backups.retentionValue", { count: schedule.retainCount, days: schedule.retainDays })}`}</p>
        {schedule.enabled && <p className="text-muted-foreground">{t("backups.next")}: {date(schedule.nextAt)}</p>}
        <p className="text-muted-foreground">{t("userBackups.last")}: {lastResult ? t(lastResult.state === "denied" ? "userBackups.denied" : `backups.state.${lastResult.state}`) : t("backups.unknown")}</p>
        {reasons.map(reason => <p key={reason} className="text-warning-foreground">{t(`userBackups.reason.${reason}`)}</p>)}
        {schedule.retention === "failed" && <p className="text-destructive">{t("backups.retentionState")}: {t("backups.retention.failed")}</p>}
      </div>
      <div className="ml-auto flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onEdit}>{t("userBackups.edit")}</Button>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onToggle}>{t(schedule.enabled ? "userBackups.disable" : "userBackups.enable")}</Button>
      </div>
    </li>
  );
}

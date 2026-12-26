"use client";

import { ChevronDown, Plus, RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Value } from "@/components/value";
import { Verdict } from "@/components/verdict";
import { formatAge, ViewEmpty, ViewLoading } from "@/components/view-state";
import { backupOperation, ProjectReadError } from "@/features/projects/project-reads-client";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import { readStoredValue, writeStoredValue } from "@/lib/browser-storage";
import { cn } from "@/lib/utils";
import { RESTORE_CONFIRMATION } from "@/shared/contracts/backup-operations";
import type { BackupJobDto, BackupResult, RestoreJobDto } from "@/shared/contracts/backup-results";
import { backupIdSchema } from "@/shared/contracts/backups";

import { type BackupEntry, type BackupOverview, backupVerdict, type CopyFilter, filterCopies, formatInterval, lastGoodCopy } from "./backup-model";

const STORAGE_NAME = "backup-operation";
/** A create or restore under its key, kept for the tab until its outcome is known. */
type SavedRequest = { request: "create"; idempotencyKey: string } | { request: "restore"; backupId: string; idempotencyKey: string };

function savedRequest(raw: unknown): SavedRequest | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { request, backupId, idempotencyKey } = raw as Record<string, unknown>;
  if (typeof idempotencyKey !== "string" || !/^[a-f0-9]{48}$/.test(idempotencyKey)) return null;
  if (request === "create") return { request, idempotencyKey };
  const copy = request === "restore" ? backupIdSchema.safeParse(backupId) : null;
  return copy?.success ? { request: "restore", backupId: copy.data, idempotencyKey } : null;
}
// The local dashboard also supports HTTP, where randomUUID is unavailable.
const requestKey = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, "0")).join("");
const focusNode = (node: HTMLElement | null) => { node?.focus(); };

/** Backups of the whole installation. Explicit refresh uses no additional polling or dashboard event subscription. */
export function BackupsSection({ token }: { token: string }) {
  const { t, locale } = useI18n();
  const [overview, setOverview] = useState<(BackupOverview & { readAt: number }) | null>(null);
  const credential = useMemo(() => ({ kind: "installation" as const, token }), [token]);
  const [preview, setPreview] = useState<BackupResult<"backup.preview"> | null>(null);
  const [operation, setOperation] = useState<BackupJobDto | RestoreJobDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [filter, setFilter] = useState<CopyFilter>("all");
  /** The copy whose preview was open last: its button takes the focus back. */
  const [previewed, setPreviewed] = useState<string | null>(null);
  const filterPlace = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const generation = useRef(0);
  const saved = useRef<SavedRequest | null>(null);
  const [retry, setRetry] = useState<SavedRequest | null>(null);
  const takeFocusBack = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    node.focus();
    setPreviewed(null);
  }, []);
  const fail = useCallback((cause: unknown) => {
    const refused = cause instanceof ProjectReadError ? cause : null;
    const denied = refused !== null && (refused.status === 401 || refused.status === 403);
    if (denied) { setOverview(null); setPreview(null); setOperation(null); setRetry(null); setPreviewed(null); }
    setError(t(denied ? "backups.forbidden" : refused?.category === "busy" ? "backups.busy"
      : refused === null || refused.status === 0 ? "backups.disconnected" : "backups.failed"));
  }, [t]);
  const load = useCallback(async () => {
    const data = await backupOperation(credential, "backup.overview", {});
    const input = saved.current;
    let status: BackupJobDto | RestoreJobDto | null = null;
    let statusError: ProjectReadError | null = null;
    if (input) {
      try {
        status = await backupOperation(credential, "backup.status", { request: input.request, idempotencyKey: input.idempotencyKey });
      } catch (cause) {
        // A request refused before it was accepted has no record. Keep the catalogue
        // and the original request for an explicit retry, without success.
        if (!(cause instanceof ProjectReadError) || cause.status !== 404) throw cause;
        statusError = cause;
      }
    }
    return { data: { ...data, readAt: Date.now() }, status, input, statusError };
  }, [credential]);
  const apply = useCallback((result: Awaited<ReturnType<typeof load>>) => {
    // A known request answers a repeat with its first answer, so only one without a record is worth repeating.
    setOverview(result.data); setOperation(result.status); setRetry(result.status ? null : result.input); setError(null);
    if (result.statusError) fail(result.statusError);
  }, [fail]);
  const refresh = useCallback(async () => {
    const current = generation.current;
    try { const result = await load(); if (generation.current === current) apply(result); }
    catch (cause) { if (generation.current === current) fail(cause); }
  }, [load, apply, fail]);
  useEffect(() => {
    const current = ++generation.current;
    try {
      const value = readStoredValue(window.sessionStorage, STORAGE_NAME);
      const stored = value ? JSON.parse(value) : null;
      saved.current = stored?.credential === token.slice(0, 40) ? savedRequest(stored.input) : null;
    } catch { saved.current = null; }
    let disposed = false;
    void load().then(result => { if (!disposed && generation.current === current) apply(result); }, cause => { if (!disposed && generation.current === current) fail(cause); });
    return () => { disposed = true; };
  }, [token, load, apply, fail]);
  const run = async (work: (current: () => boolean) => Promise<void>) => {
    if (busy.current) return;
    busy.current = true; setPending(true); setError(null);
    const started = generation.current;
    const current = () => generation.current === started;
    try { await work(current); }
    catch (cause) { if (current()) fail(cause); }
    finally { busy.current = false; setPending(false); }
  };
  const showPreview = (backupId: string) => run(async current => {
    const data = await backupOperation(credential, "backup.preview", { backupId });
    if (current()) { setPreview(data); setPreviewed(backupId); }
  });
  const submit = (input: SavedRequest) => run(async current => {
    saved.current = input; setRetry(input);
    writeStoredValue(window.sessionStorage, STORAGE_NAME, JSON.stringify({ credential: token.slice(0, 40), input }));
    const options = { idempotencyKey: input.idempotencyKey };
    const data = input.request === "create" ? await backupOperation(credential, "backup.create", {}, options)
      : await backupOperation(credential, "backup.restore", { backupId: input.backupId, confirmation: RESTORE_CONFIRMATION }, options);
    if (current()) { setOperation(data); setRetry(null); setPreview(null); }
    if (input.request === "create") await refresh();
  });

  const readAt = overview?.readAt ?? 0;
  const date = (value: string | null) => value ? new Date(value).toLocaleString(locale) : t("backups.unknown");
  const age = (value: string) => formatAge(locale, Date.parse(value), readAt);

  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4 text-sm">
      {error && <Alert variant="destructive"><AlertDescription className="break-words">{error}</AlertDescription></Alert>}
      {operation && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <p role="status">{t("backups.operation")}: <span className="font-medium">{t(`backups.state.${operation.state}`)}</span></p>
          <Value kind="id" value={operation.operationId} hideLabel />
        </div>
      )}
      {preview ? (
        <RestorePreviewPanel key={preview.backup.id} backup={preview.backup} pending={pending}
          when={preview.backup.createdAt ? `${date(preview.backup.createdAt)} (${age(preview.backup.createdAt)})` : t("backups.unknown")}
          onCancel={() => setPreview(null)}
          onConfirm={() => void submit({ request: "restore", backupId: preview.backup.id, idempotencyKey: requestKey() })} />
      ) : (
        <>
          {overview && <BackupState overview={overview} />}
          <div className="flex flex-wrap items-center gap-2">
            {overview?.policy.networkActions.includes("create") && (
              <Button type="button" disabled={pending} onClick={() => void submit({ request: "create", idempotencyKey: requestKey() })}><Plus aria-hidden />{t("backups.create")}</Button>
            )}
            {retry && (
              <Button type="button" variant="outline" disabled={pending} onClick={() => void submit(retry)}><RotateCcw aria-hidden />{t("backups.retry")}</Button>
            )}
            <Button type="button" variant="outline" disabled={pending} onClick={() => void refresh()}><RefreshCw aria-hidden />{t("backups.refresh")}</Button>
            {overview && (overview.copies.length > 1 || filter !== "all") && (
              <div ref={filterPlace} className="ml-auto min-w-0">
                <FilterSelect label={t("backups.filter")} value={filter} onChange={value => setFilter(value as CopyFilter)}
                  options={[["all", t("backups.filter.all")], ["restorable", t("backups.filter.restorable")], ["problem", t("backups.filter.problem")]]} />
              </div>
            )}
          </div>
          {!overview && !error && <ViewLoading shape="table" />}
          {overview && (overview.copies.length === 0 ? <ViewEmpty title={t("backups.empty")} description={t("backups.emptyHelp")} /> : (
            <CopyList copies={filterCopies(overview.copies, filter)} previewed={previewed} onReturn={takeFocusBack} date={date} age={age}
              onClearFilter={() => { setFilter("all"); filterPlace.current?.querySelector("button")?.focus(); }}
              onRestore={overview.policy.networkActions.includes("restore") ? id => void showPreview(id) : undefined}
              restoreDisabled={pending} />
          ))}
          {overview && <ServicePolicy overview={overview} date={date} />}
        </>
      )}
    </div>
  );
}

function BackupState({ overview }: { overview: BackupOverview & { readAt: number } }) {
  const { t, locale } = useI18n();
  const { copies, policy, schedule, readAt } = overview;
  const verdict = backupVerdict(overview, readAt);
  const good = lastGoodCopy(copies);
  const size = copies.reduce((sum, copy) => sum + (copy.sizeBytes ?? 0), 0);
  return (
    <Verdict tone={verdict.tone}
      text={t(`backups.verdict.${verdict.text}`, good ? { age: formatAge(locale, Date.parse(good.createdAt), readAt) } : undefined)}
      figures={[
        {
          label: t("backups.schedule"),
          value: policy.intervalSeconds === null ? t("backups.disabled") : t("backups.every", { interval: formatInterval(locale, policy.intervalSeconds) }),
          hint: policy.intervalSeconds === null ? undefined : `${t("backups.next")}: ${schedule.nextAt ? new Date(schedule.nextAt).toLocaleString(locale) : t("backups.unknown")}`,
        },
        { label: t("backups.count"), value: copies.length.toLocaleString(locale), hint: t("backups.countSize", { size: formatBytes(size) ?? "", budget: formatBytes(policy.maxBytes) ?? "" }) },
      ]} />
  );
}

function CopyList({ copies, previewed, onReturn, date, age, onRestore, restoreDisabled, onClearFilter }: {
  copies: readonly BackupEntry[];
  previewed: string | null;
  onReturn: (node: HTMLElement | null) => void;
  date: (value: string | null) => string;
  age: (value: string) => string;
  /** Absent when the policy does not offer a restore here. */
  onRestore?: (id: string) => void;
  restoreDisabled: boolean;
  onClearFilter: () => void;
}) {
  const { t } = useI18n();
  if (copies.length === 0) {
    return <ViewEmpty title={t("backups.filter.none")} action={<Button type="button" variant="outline" size="sm" onClick={onClearFilter}>{t("backups.filter.clear")}</Button>} />;
  }
  return (
    <ul className="divide-y border-y" aria-label={t("backups.copies")}>
      {copies.map(copy => (
        <li key={copy.id} data-backup-row={copy.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
          <div className="min-w-0 grow basis-56">
            <p className="flex flex-wrap gap-x-2">
              <span className="font-medium tabular-nums">{date(copy.createdAt)}</span>
              {copy.createdAt && <span className="text-muted-foreground">{age(copy.createdAt)}</span>}
            </p>
            <Value kind="id" value={copy.id} hideLabel />
          </div>
          <CopyFacts copy={copy} />
          {onRestore && (
            <Button ref={copy.id === previewed ? onReturn : undefined} type="button" variant="outline" size="sm" className="ml-auto"
              disabled={restoreDisabled || copy.compatibility !== "supported"} onClick={() => onRestore(copy.id)} aria-label={`${t("backups.restore")} ${copy.id}`}>
              {t("backups.restore")}
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Size and state of a copy; compatibility is named only when it stops a restore. */
function CopyFacts({ copy }: { copy: BackupEntry }) {
  const { t } = useI18n();
  return (
    <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
      <span className="tabular-nums">{formatBytes(copy.sizeBytes) ?? t("backups.unknown")}</span>
      {copy.compatibility !== "supported" && <span className="text-destructive">{t("backups.compatibility.unsupported")}</span>}
      <span className={cn(copy.verification === "unverified" && "text-warning-foreground", copy.verification === "failed" && "text-destructive")}>{t(`backups.verification.${copy.verification}`)}</span>
      {copy.protected && <span>{t("backups.protected")}</span>}
    </p>
  );
}

function ServicePolicy({ overview: { policy, schedule }, date }: { overview: BackupOverview; date: (value: string | null) => string }) {
  const { t, locale } = useI18n();
  const last = schedule.lastOperation;
  const rows: [string, string][] = [
    [t("backups.last"), last ? `${t(`backups.state.${last.state}`)}, ${date(last.finishedAt ?? last.createdAt)}` : t("backups.unknown")],
    [t("backups.retention"), t("backups.retentionValue", { count: policy.retainCount, days: policy.retainDays })],
    [t("backups.retentionState"), t(`backups.retention.${schedule.retention}`)],
    [t("backups.limits"), `${formatInterval(locale, policy.timeoutSeconds)} / ${policy.queueLimit}`],
  ];
  return (
    <Collapsible className="grid gap-2">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="ghost" size="sm" className="group/policy -ml-2.5 w-fit text-muted-foreground">
          <ChevronDown aria-hidden className="transition-transform duration-150 group-data-[state=closed]/policy:-rotate-90 motion-reduce:transition-none" />{t("backups.policy")}
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-2">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
          {rows.map(([label, value]) => <div key={label} className="contents"><dt className="text-muted-foreground">{label}</dt><dd className="min-w-0 break-words">{value}</dd></div>)}
        </dl>
        <p className="max-w-prose text-xs text-muted-foreground">{t("backups.policyReadOnly")}</p>
      </CollapsibleContent>
    </Collapsible>
  );
}

const RESTORE_EFFECTS = ["replaces", "stops", "revokes", "keeps"] as const;

function RestorePreviewPanel({ backup, when, pending, onCancel, onConfirm }: {
  backup: BackupEntry;
  when: string;
  pending: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const [confirmed, setConfirmed] = useState(false);
  const confirmId = useId();
  return (
    <section ref={focusNode} tabIndex={-1} aria-label={t("backups.preview")} className="grid gap-4 outline-none">
      <div className="grid gap-1">
        <h3 className="text-base font-medium">{t("backups.preview")}</h3>
        <p>{t("backups.dataDate")}: <span className="font-medium">{when}</span></p>
        <p className="font-mono text-xs break-all text-muted-foreground">{backup.id}</p>
        <CopyFacts copy={backup} />
      </div>
      <dl className="grid gap-x-4 gap-y-2 border-y py-3 sm:grid-cols-[auto_1fr]">
        {RESTORE_EFFECTS.map(effect => (
          <div key={effect} className="sm:contents">
            <dt className="font-medium">{t(`backups.restoreEffect.${effect}`)}</dt>
            <dd className="text-muted-foreground">{t(`backups.restoreEffect.${effect}.what`)}</dd>
          </div>
        ))}
      </dl>
      <div className="flex items-start gap-3">
        <Checkbox id={confirmId} className="mt-0.5" checked={confirmed} onCheckedChange={checked => setConfirmed(checked === true)} />
        <Label htmlFor={confirmId} className="leading-5 font-normal">{t("backups.confirmLoss")}</Label>
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" onClick={onCancel}>{t("common.cancel")}</Button>
        <Button type="button" variant="destructive" disabled={!confirmed || pending} onClick={onConfirm}>{t("backups.confirmRestore")}</Button>
      </div>
    </section>
  );
}

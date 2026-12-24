"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { systemFailureMessage, type SystemSession } from "@/features/system/system-session";
import { CAPACITY_MAX_LIMIT, CAPACITY_MIN_LIMIT } from "@/shared/contracts/system-operations";
import type { CapacityDto } from "@/shared/contracts/system-results";
import { AlertTriangle, LoaderCircle } from "lucide-react";
import { FormEvent, useId, useRef, useState } from "react";

export type CapacityView = Omit<CapacityDto, "available"> & { holdersTruncated?: boolean };

/**
 * The server limit (`capacity.set`). It is an absolute setting sent without a key, so repeating it sets the same
 * value. A failure stays beside the form that asked; without `writable` the form only shows the settings. A field the
 * user has not touched follows the controller, and a saved one follows it again from the next reading on.
 */
export function CapacityForm({ status, session, writable = true }: { status: CapacityView; session: SystemSession | null; writable?: boolean }) {
  const { t } = useI18n();
  const id = useId();
  const [draft, setDraft] = useState<{ enabled?: boolean; limit?: string }>({});
  const [saved, setSaved] = useState(false);
  const [reading, setReading] = useState(status);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  if (reading !== status) {
    setReading(status);
    if (saved) {
      setSaved(false);
      setDraft({});
    }
  }
  const enabled = draft.enabled ?? status.enabled;
  const limit = draft.limit ?? String(status.limit);
  const change = (next: { enabled?: boolean; limit?: string }) => { setSaved(false); setDraft(current => ({ ...current, ...next })); };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!session || saving.current) return;
    saving.current = true;
    setPending(true);
    setError(null);
    try {
      await session.write("capacity.set", { enabled, limit: Number(limit) }, t("capacity.saved"));
      setSaved(true);
    } catch (cause) {
      setError(systemFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      saving.current = false;
      setPending(false);
    }
  };

  const unnamed = status.used - status.holders.length;
  return (
    <form className="grid min-w-0 gap-5" onSubmit={(event) => void save(event)}>
      <div className="grid gap-2 text-sm" data-capacity-usage>
        <p className="font-medium tabular-nums">{t("capacity.usage", { used: status.used, limit: status.enabled ? status.limit : "∞" })}</p>
        {status.enabled && (
          <span aria-hidden className="block h-1.5 max-w-sm overflow-hidden rounded-full bg-muted">
            <span className={cn("block h-full rounded-full", status.used >= status.limit ? "bg-warning-foreground" : "bg-primary")} style={{ width: `${Math.min(1, status.used / status.limit) * 100}%` }} />
          </span>
        )}
        {status.holders.length > 0 && (
          <ul className="grid gap-1 text-xs">
            {status.holders.map(holder => <li key={holder.registrationId} className="flex flex-wrap gap-x-2"><span className="break-words">{holder.registrationName}</span><span className="text-muted-foreground">{t(`phase.${holder.phase}`)}</span></li>)}
          </ul>
        )}
        {(status.holdersTruncated || unnamed > 0) && <p className="text-xs text-muted-foreground">{status.holdersTruncated ? t("capacity.holdersTruncated") : t("capacity.unnamedHolders", { count: unnamed })}</p>}
      </div>
      <div className="flex items-start justify-between gap-4 border-t pt-4">
        <div className="min-w-0"><Label htmlFor={`${id}-enabled`}>{t("capacity.enabled")}</Label><p className="mt-1 text-xs text-muted-foreground">{t("capacity.enabledHint")}</p></div>
        <Switch id={`${id}-enabled`} checked={enabled} onCheckedChange={next => change({ enabled: next })} disabled={!writable} />
      </div>
      <div className="grid gap-2">
        <Label htmlFor={`${id}-limit`}>{t("capacity.limit")}</Label>
        <Input id={`${id}-limit`} type="number" className="max-w-32 font-mono" min={CAPACITY_MIN_LIMIT} max={CAPACITY_MAX_LIMIT} value={limit} onChange={(event) => change({ limit: event.target.value })} disabled={!writable} required />
        <p className="text-xs text-muted-foreground">{t(writable ? "capacity.loweringHint" : "capacity.readOnly")}</p>
      </div>
      {error ? <Alert variant="destructive" role="alert" data-capacity-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
      {writable && (
        <Button type="submit" className="w-fit" disabled={pending || !session}>{pending && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{t("common.save")}</Button>
      )}
    </form>
  );
}

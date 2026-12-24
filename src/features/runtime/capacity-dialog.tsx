"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useI18n } from "@/i18n/provider";
import { systemFailureMessage, type SystemSession } from "@/features/system/system-session";
import { CAPACITY_MAX_LIMIT, CAPACITY_MIN_LIMIT } from "@/shared/contracts/system-operations";
import type { CapacityDto } from "@/shared/contracts/system-results";
import { AlertTriangle, Gauge, LoaderCircle } from "lucide-react";
import { FormEvent, useId, useRef, useState } from "react";

export type CapacityView = Omit<CapacityDto, "available"> & { holdersTruncated?: boolean };

interface CapacityDialogProps {
  /** Null until it was read: nothing may be saved over a limit the user has not seen. */
  status: CapacityView | null;
  session: SystemSession | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  returnFocus?: () => void;
}

export function CapacityDialog({ status, session, open: controlledOpen, onOpenChange, returnFocus }: CapacityDialogProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const isOpen = controlledOpen ?? open;
  const changeOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setOpen(next);
  };

  return <Dialog open={isOpen} onOpenChange={changeOpen}>
    {controlledOpen === undefined && <DialogTrigger asChild>
      <Button variant="outline" size="sm" className="gap-2" aria-label={t("capacity.openSettings")}><Gauge aria-hidden />{!status ? "—" : status.enabled ? `${status.used}/${status.limit}` : status.used}</Button>
    </DialogTrigger>}
    <DialogContent className="sm:max-w-lg" onCloseAutoFocus={returnFocus ? (event) => { event.preventDefault(); returnFocus(); } : undefined}>
      <DialogHeader><DialogTitle>{t("capacity.title")}</DialogTitle><DialogDescription>{t("capacity.description")}</DialogDescription></DialogHeader>
      {status ? <CapacityForm key={isOpen ? "open" : "closed"} status={status} session={session} close={() => changeOpen(false)} />
        : <p role="status" className="text-sm text-muted-foreground" data-capacity-unread>{t("capacity.unread")}</p>}
    </DialogContent>
  </Dialog>;
}

/**
 * The server limit (`capacity.set`). It is an absolute setting sent without a key, so repeating it sets the same
 * value. A failure stays beside the form that asked; without `writable` the form only shows the settings.
 */
export function CapacityForm({ status, session, writable = true, close }: { status: CapacityView; session: SystemSession | null; writable?: boolean; close?: () => void }) {
  const { t } = useI18n();
  const id = useId();
  const [enabled, setEnabled] = useState(status.enabled);
  const [limit, setLimit] = useState(String(status.limit));
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!session || saving.current) return;
    saving.current = true;
    setPending(true);
    setError(null);
    try {
      await session.write("capacity.set", { enabled, limit: Number(limit) }, t("capacity.saved"));
      close?.();
    } catch (cause) {
      setError(systemFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      saving.current = false;
      setPending(false);
    }
  };

  return <form className="space-y-5" onSubmit={(event) => void save(event)}>
    <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
      <div><Label htmlFor={`${id}-enabled`}>{t("capacity.enabled")}</Label><p className="text-xs text-muted-foreground">{t("capacity.enabledHint")}</p></div>
      <Switch id={`${id}-enabled`} checked={enabled} onCheckedChange={setEnabled} disabled={!writable} />
    </div>
    <div className="space-y-2"><Label htmlFor={`${id}-limit`}>{t("capacity.limit")}</Label><Input id={`${id}-limit`} type="number" min={CAPACITY_MIN_LIMIT} max={CAPACITY_MAX_LIMIT} value={limit} onChange={(event) => setLimit(event.target.value)} disabled={!writable} required /></div>
    <div className="rounded-lg border bg-muted/50 p-3 text-sm" data-capacity-usage><p>{t("capacity.usage", { used: status.used, limit: status.enabled ? status.limit : "∞" })}</p>
      {status.holders.length > 0 && <ul className="mt-2 space-y-1 text-xs text-muted-foreground">{status.holders.map((holder) => <li key={holder.registrationId}>{holder.registrationName} · {t(`phase.${holder.phase}`)}</li>)}</ul>}
      {status.holdersTruncated && <p className="mt-2 text-xs text-muted-foreground">{t("capacity.holdersTruncated")}</p>}
    </div>
    {writable ? <p className="text-xs text-muted-foreground">{t("capacity.loweringHint")}</p> : <p className="text-sm text-muted-foreground">{t("capacity.readOnly")}</p>}
    {error ? <Alert variant="destructive" role="alert" data-capacity-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
    {writable && <div className="flex justify-end gap-2">{close && <Button type="button" variant="ghost" onClick={close}>{t("common.cancel")}</Button>}<Button type="submit" disabled={pending || !session}>{pending && <LoaderCircle className="animate-spin" aria-hidden />}{t("common.save")}</Button></div>}
  </form>;
}

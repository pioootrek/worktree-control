"use client";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { TEST_QUEUE_MAX_LIMIT, TEST_QUEUE_MIN_LIMIT } from "@/shared/contracts/test-run-operations";
import { AlertTriangle, LoaderCircle, TestTube2 } from "lucide-react";
import { FormEvent, useId, useRef, useState } from "react";

import type { TestQueueView } from "./test-activity";
import { testReadFailureText } from "./test-run-model";
import { testRunFailureMessage, type TestRunSession } from "./test-run-session";

interface TestQueueDialogProps {
  /** The queue as `test_queue.read` last released it; unknown until then. */
  queue: TestQueueView;
  session: TestRunSession | null;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  returnFocus?: () => void;
}

/**
 * The test queue's limit (D3-7): `test_queue.read` gives the counts, `test_queue.set` the limit. The limit is an
 * absolute setting sent without a key, so repeating it sets the same value. A failure is shown inside the dialog,
 * where it was asked; the counts are the dashboard's last read and say so while unknown.
 */
export function TestQueueDialog({ queue, session, open: controlledOpen, onOpenChange, returnFocus }: TestQueueDialogProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const isOpen = controlledOpen ?? open;
  const changeOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setOpen(next);
  };
  const status = queue.status;

  return <Dialog open={isOpen} onOpenChange={changeOpen}>
    {controlledOpen === undefined && <DialogTrigger asChild>
      <Button variant="outline" size="sm" className="gap-2" aria-label={t("tests.openSettings")}><TestTube2 aria-hidden />{status ? `${status.running}/${status.limit}` : "—"}{status && status.queued > 0 && <Badge variant="secondary">+{status.queued}</Badge>}</Button>
    </DialogTrigger>}
    <DialogContent closeLabel={t("common.close")} className="sm:max-w-lg" onCloseAutoFocus={returnFocus ? (event) => { event.preventDefault(); returnFocus(); } : undefined}>
      <DialogHeader><DialogTitle>{t("tests.queueTitle")}</DialogTitle><DialogDescription>{t("tests.queueDescription")}</DialogDescription></DialogHeader>
      {/* Mounted per opening: a limit that arrives or changes while it is open never replaces the draft. */}
      <TestQueueForm key={isOpen ? "open" : "closed"} queue={queue} session={session} close={() => changeOpen(false)} />
    </DialogContent>
  </Dialog>;
}

function TestQueueForm({ queue, session, close }: Pick<TestQueueDialogProps, "queue" | "session"> & { close: () => void }) {
  const { t } = useI18n();
  const status = queue.status;
  const limitId = useId();
  /** The user's own value; until they type, the field shows the limit as last read, also one that arrives later. */
  const [draft, setDraft] = useState<string | null>(null);
  const limit = draft ?? (status ? String(status.limit) : "");
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // Set before the first await: a second submit before the re-render sends nothing.
    if (!session || saving.current) return;
    saving.current = true;
    setPending(true);
    setError(null);
    try {
      await session.write("test_queue.set", { limit: Number(limit) }, t("tests.queueSaved"));
      close();
    } catch (cause) {
      setError(testRunFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      saving.current = false;
      setPending(false);
    }
  };

  return <form className="space-y-5" onSubmit={(event) => void save(event)}>
    <div className="space-y-2"><Label htmlFor={limitId}>{t("tests.limit")}</Label><Input id={limitId} type="number" min={TEST_QUEUE_MIN_LIMIT} max={TEST_QUEUE_MAX_LIMIT} value={limit} onChange={(event) => setDraft(event.target.value)} required /></div>
    <p className="rounded-lg border bg-muted/50 p-3 text-sm" data-test-queue-usage>{status
      ? t("tests.queueUsageAvailable", { running: status.running, queued: status.queued, available: status.available })
      : t("tests.queueUnknown")}</p>
    {status && !status.admissionAvailable ? <Alert variant="warning" role="status" data-test-queue-blocked><AlertTriangle aria-hidden /><AlertDescription>{t("tests.queueBlocked")}</AlertDescription></Alert> : null}
    {queue.failure ? <Alert variant="warning" role="status"><AlertTriangle aria-hidden /><AlertDescription>{queue.failure === "access" ? t("tests.queueAccess") : testReadFailureText(queue.failure, t)}</AlertDescription></Alert> : null}
    {error ? <Alert variant="destructive" role="alert" data-test-queue-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
    <div className="flex justify-end gap-2"><Button type="button" variant="ghost" onClick={close}>{t("common.cancel")}</Button><Button type="submit" disabled={pending || !session}>{pending && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}{t("common.save")}</Button></div>
  </form>;
}

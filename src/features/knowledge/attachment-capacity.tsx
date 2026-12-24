"use client";

import { useEffect, useState } from "react";
import type { KnowledgeAttachmentPolicy } from "@/shared/contracts/knowledge-attachments";
import { useI18n } from "@/i18n/provider";
import { Button } from "@/components/ui/button";
import { knowledgeRequest, isKnowledgeAccessError, type KnowledgeCredential } from "./knowledge-client";
import { credentialKey } from "./knowledge-hints";

export function AttachmentCapacity({ token, projectId, refreshVersion }: { token: KnowledgeCredential; projectId: string; refreshVersion: number }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [retry, setRetry] = useState(0);
  const [state, setState] = useState<{ version: string; policy?: KnowledgeAttachmentPolicy; error?: "denied" | "failed" }>();
  const version = `${credentialKey(token)}:${projectId}:${refreshVersion}:${retry}`;
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void knowledgeRequest<KnowledgeAttachmentPolicy>(token, "attachment_policy", { projectId }, abort.signal)
      .then(policy => { if (!abort.signal.aborted) setState({ version, policy }); })
      .catch(error => { if (!abort.signal.aborted) setState({ version, error: isKnowledgeAccessError(error) ? "denied" : "failed" }); });
    return () => abort.abort();
  }, [open, token, projectId, version]);
  const current = state?.version === version ? state : undefined;
  const number = (value: number) => new Intl.NumberFormat(locale).format(value);
  // Collapsing drops the answer, so reopening shows only a reply read for that opening.
  return <details className="shrink-0 text-sm" onToggle={event => { const next = event.currentTarget.open; if (!next) setState(undefined); setOpen(next); }}>
    <summary className="w-fit cursor-pointer text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">{t("attachmentCapacity.title")}</summary>
    {open && <div className="mt-3 max-h-64 space-y-3 overflow-y-auto" aria-live="polite">
      {!current && <p role="status">{t("knowledge.loading")}</p>}
      {current?.error && <div role="alert" className="flex flex-wrap items-center gap-3"><p>{t(current.error === "denied" ? "attachmentCapacity.denied" : "knowledge.loadFailed")}</p><Button size="sm" variant="outline" onClick={() => setRetry(value => value + 1)}>{t("knowledge.refresh")}</Button></div>}
      {current?.policy && <>
        <dl className="grid gap-3 sm:grid-cols-3">
          <div><dt className="text-xs text-muted-foreground">{t("attachmentCapacity.file")}</dt><dd className="font-mono tabular-nums">{number(current.policy.limits.fileBytes)} B</dd></div>
          <div><dt className="text-xs text-muted-foreground">{t("attachmentCapacity.bytes")}</dt><dd className="font-mono tabular-nums">{t("attachmentCapacity.usage", { used: number(current.policy.used.bytes), limit: number(current.policy.limits.projectBytes) })} B</dd><dd className="font-mono tabular-nums">{t("attachmentCapacity.remaining", { value: number(current.policy.remaining.bytes) })} B</dd></div>
          <div><dt className="text-xs text-muted-foreground">{t("attachmentCapacity.records")}</dt><dd className="font-mono tabular-nums">{t("attachmentCapacity.usage", { used: number(current.policy.used.files), limit: number(current.policy.limits.projectFiles) })}</dd><dd className="font-mono tabular-nums">{t("attachmentCapacity.remaining", { value: number(current.policy.remaining.files) })}</dd></div>
        </dl>
        <p className="max-w-prose text-xs text-muted-foreground">{t("attachmentCapacity.accounting")}</p>
        <p role="status" className={current.policy.exceeded.length ? "text-warning-foreground" : "text-success-foreground"}>{t(current.policy.exceeded.length ? "attachmentCapacity.exceeded" : "attachmentCapacity.within")}</p>
        {current.policy.exceeded.length > 0 && <ul className="list-disc pl-5">{current.policy.exceeded.map(item => <li key={item.constraint}>{t(item.constraint === "projectFiles" ? "attachmentCapacity.records" : item.constraint === "fileBytes" ? "attachmentCapacity.file" : "attachmentCapacity.bytes")}: {number(item.used)} / {number(item.limit)} {item.unit === "bytes" ? "B" : t("attachmentCapacity.recordsUnit")}</li>)}</ul>}
      </>}
    </div>}
  </details>;
}

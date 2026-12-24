"use client";

import { useEffect, useRef, useState } from "react";
import { ChevronDown, Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ViewLoading } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { writeClipboard } from "@/lib/clipboard";
import type { KnowledgeContextMemory, KnowledgeExport, KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";
import { knowledgeRequest, type KnowledgeCredential } from "./knowledge-client";
import { knowledgeSourceHref as sourceHref } from "@/shared/contracts/knowledge-links";
import { ChoiceField } from "./choice-field";

const PAGE_SIZES = ["1", "5", "10", "25"] as const;

/**
 * `exportable` is a hint from the session description: false hides nothing
 * but disables the export and copy controls, which need `knowledge:export`.
 * The controller still decides every export.
 */
export function TaskContext({ token, projectId, taskId, changeVersion, exportable }: { token: KnowledgeCredential; projectId: string; taskId: string; changeVersion: number; exportable: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [context, setContext] = useState<KnowledgeTaskContext | null>(null);
  const [offset, setOffset] = useState(0);
  const [limit, setLimit] = useState(25);
  const [previousOffsets, setPreviousOffsets] = useState<number[]>([]);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "busy" | "copied">("idle");
  const [copyFallback, setCopyFallback] = useState("");
  const [exported, setExported] = useState<{ fingerprint: string; offset: number; limit: number } | null>(null);
  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    void knowledgeRequest<KnowledgeTaskContext>(token, "task_context", { projectId, taskId, offset, limit }, abort.signal)
      .then(value => { if (!abort.signal.aborted) { setContext(value); setError(false); } })
      .catch(() => { if (!abort.signal.aborted) { setContext(null); setError(true); } });
    return () => abort.abort();
  }, [token, projectId, taskId, open, offset, limit, version, changeVersion]);
  const download = async (format: "json" | "markdown") => {
    try {
      const value = await knowledgeRequest<KnowledgeExport>(token, "export_context", { projectId, taskId, offset, limit, format });
      const url = URL.createObjectURL(new Blob([value.content], { type: format === "json" ? "application/json" : "text/markdown;charset=utf-8" }));
      const link = document.createElement("a"); link.href = url; link.download = `task-context-${taskId}-${offset}.${format === "json" ? "json" : "md"}`;
      link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExported({ fingerprint: value.fingerprint, offset, limit }); setError(false); setVersion(v => v + 1);
    } catch { setError(true); }
  };
  /** The copy under way. Another page or task ends it, so its late answer never replaces a newer copy in the clipboard. */
  const copying = useRef<AbortController | null>(null);
  useEffect(() => () => copying.current?.abort(), []);
  const copyForAgent = async () => {
    copying.current?.abort();
    const { signal } = copying.current = new AbortController();
    setCopyState("busy"); setCopyFallback("");
    try {
      const value = await knowledgeRequest<KnowledgeExport>(token, "export_context", { projectId, taskId, offset, limit, format: "markdown" }, signal);
      if (signal.aborted) return;
      const written = await writeClipboard(value.content);
      if (signal.aborted) return;
      if (written) setCopyState("copied");
      else { setCopyFallback(value.content); setCopyState("idle"); }
      setExported({ fingerprint: value.fingerprint, offset, limit }); setError(false); setOpen(true); setVersion(v => v + 1);
    } catch { if (!signal.aborted) { setError(true); setCopyState("idle"); } }
  };
  /** Another page or page size: what was copied or shown before belongs to the old one. */
  const show = (next: { offset: number; limit?: number; previous: number[] }) => {
    copying.current?.abort();
    if (next.limit) setLimit(next.limit);
    setOffset(next.offset); setPreviousOffsets(next.previous); setContext(null); setCopyState("idle"); setCopyFallback("");
  };
  const stale = context && exported && exported.offset === offset && exported.limit === limit && exported.fingerprint !== context.fingerprint;
  return <section aria-label={t("knowledge.taskContext")} className="space-y-3">
    <div className="flex flex-wrap gap-2">
      <Button disabled={!exportable || copyState === "busy"} aria-describedby={exportable ? undefined : `context-export-help-${taskId}`} onClick={() => void copyForAgent()}><Copy aria-hidden />{t("knowledge.copyForAgent")}</Button>
      <Button variant="outline" onClick={() => { setOpen(true); setVersion(v => v + 1); }}>{t("knowledge.taskContext")}{!open && <ChevronDown aria-hidden />}</Button>
    </div>
    {!exportable && <p id={`context-export-help-${taskId}`} className="text-sm text-muted-foreground">{t("knowledge.exportNotPermitted")}</p>}
    {copyState === "copied" && <p role="status" className="text-sm text-success-foreground">{t("knowledge.contextCopied")}</p>}
    {copyFallback && <div className="space-y-1.5"><Label htmlFor={`copy-context-${taskId}`}>{t("knowledge.copyManually")}</Label><Textarea id={`copy-context-${taskId}`} readOnly className="max-h-64 min-h-40 font-mono text-xs md:text-xs" value={copyFallback} onFocus={event => event.target.select()} /></div>}
    {(copyState === "copied" || copyFallback) && <p className="text-xs text-muted-foreground">{t("knowledge.copyScope")}</p>}
    {error && <p role="alert" className="text-sm text-destructive">{t("knowledge.contextFailed")}</p>}
    {open && <div className="space-y-4 border-l pl-4">
      {!context && !error && <ViewLoading shape="text" label={t("knowledge.contextLoading")} />}
      {context && <>
        {stale && <p role="status" className="text-sm text-warning-foreground">{t("knowledge.exportStale")}</p>}
        <p className="line-clamp-6 text-sm whitespace-pre-wrap break-words">{context.scope}</p>
        {context.scopeTruncated && <p className="text-xs text-muted-foreground">{t("knowledge.truncated")}</p>}
        <ContextGroup label={t("knowledge.decisions")} items={context.decisions} projectId={projectId} />
        <ContextGroup label={t("knowledge.proposals")} items={context.proposals} projectId={projectId} />
        <ContextGroup label={t("knowledge.openQuestions")} items={context.openQuestions} projectId={projectId} />
      </>}
      <div className="flex flex-wrap items-end gap-2">
        <div className="w-48"><ChoiceField id={`context-page-size-${taskId}`} label={t("knowledge.contextPageSize")} value={String(limit) as typeof PAGE_SIZES[number]} options={PAGE_SIZES.map(size => [size, size] as const)} onChange={size => show({ offset: 0, limit: Number(size), previous: [] })} /></div>
        {context && <>
          {(previousOffsets.length > 0 || context.nextOffset !== null) && <>
            <Button variant="outline" disabled={!previousOffsets.length} onClick={() => show({ offset: previousOffsets.at(-1)!, previous: previousOffsets.slice(0, -1) })}>{t("knowledge.previous")}</Button>
            <Button variant="outline" disabled={context.nextOffset === null} onClick={() => show({ offset: context.nextOffset!, previous: [...previousOffsets, offset] })}>{t("knowledge.nextPage")}</Button>
          </>}
          <Button variant="outline" disabled={!exportable} onClick={() => void download("json")}><Download aria-hidden />{t("knowledge.exportJson")}</Button>
          <Button variant="outline" disabled={!exportable} onClick={() => void download("markdown")}><Download aria-hidden />{t("knowledge.exportMarkdown")}</Button>
        </>}
      </div>
    </div>}
  </section>;
}

function ContextGroup({ label, items, projectId }: { label: string; items: KnowledgeContextMemory[]; projectId: string }) {
  const { t } = useI18n();
  return <div className="space-y-1.5">
    <div className="flex items-baseline gap-2"><h4 className="text-sm font-medium">{label}</h4><span className="font-mono text-xs text-muted-foreground">{items.length}</span></div>
    <ul className="divide-y">{items.map(item => <li key={item.id} className="space-y-1 py-2 first:pt-0">
      <a className="text-sm font-medium break-words underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring" href={sourceHref(projectId, { kind: "memory", id: item.id, revision: item.revision })}>{item.title} · r{item.revision}</a>
      <p className="text-sm whitespace-pre-wrap break-words text-muted-foreground">{item.excerpt}</p>
      {item.bodyTruncated && <p className="text-xs text-muted-foreground">{t("knowledge.truncated")}</p>}
      <ul>{item.sourceStates.map((state, index) => <li className="text-xs break-all text-muted-foreground" key={index}>
        {state.source.kind === "repository" ? `${state.source.sourceId} · ${state.source.commit}:${state.source.path}` : state.href
          ? <a className="underline underline-offset-2" href={state.href}>{state.source.kind === "external" ? state.source.label : `${state.source.id} · r${state.source.revision}`}</a>
          : <span>{t("knowledge.sourceUnavailable")}{"id" in state.source ? `: ${state.source.id}` : ""}</span>}
        {(state.stale || state.inactive) && <span className="text-warning-foreground"> · {t("knowledge.sourceStale")}</span>}
      </li>)}</ul>
    </li>)}</ul>
  </div>;
}

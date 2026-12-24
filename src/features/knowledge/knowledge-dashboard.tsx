"use client";

import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { ArrowLeft, Pencil, Plus, RefreshCw } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ViewFailed, ViewLoading } from "@/components/view-state";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { KnowledgeFilters } from "@/shared/contracts/knowledge";
import { AttachmentCapacity } from "./attachment-capacity";
import type { KnowledgeChange } from "./knowledge-change";
import type { KnowledgeAccess } from "./knowledge-client";
import { KnowledgeEditor, type EditorMode } from "./knowledge-editor";
import { approvalHint, credentialKey, exportHint } from "./knowledge-hints";
import { closesReader } from "./list-keyboard";
import { clearMemorySearch, memoryReturnHref } from "./memory-navigation";
import { MemoryPanel } from "./memory-panel";
import { ProjectBar } from "./project-bar";
import { ReaderBar } from "./reader-bar";
import { RecordList } from "./record-list";
import { RecordReader } from "./record-reader";
import { isNarrowed, RecordToolbar } from "./record-toolbar";
import { useEditorMode } from "./use-editor-mode";
import { useKnowledge, type KnowledgeTab } from "./use-knowledge";
import { useKnowledgeSession } from "./use-knowledge-session";
import { useReaderFocus } from "./use-reader-focus";

const subscribeLocation = (listener: () => void) => { window.addEventListener("popstate", listener); return () => window.removeEventListener("popstate", listener); };
const locationSnapshot = () => window.location.search;
const serverLocationSnapshot = () => "";

const EDITOR_TITLES = {
  task: "knowledge.addTask", thread: "knowledge.addDiscussion", reply: "knowledge.reply", from_thread: "knowledge.fromThread", edit: "knowledge.edit",
} as const satisfies Record<EditorMode, string>;

/**
 * The Knowledge view of one mounted dashboard session. `credential` and
 * `coordination` are the session's own (the account cookie, the installation
 * token or open mode, and the tab's coordination handle); both must stay
 * stable for the mount, and the parent remounts the view for another
 * session. There is no separate Knowledge credential, sign-in or disconnect.
 * The credential is never rendered or put into a key.
 */
export function KnowledgeDashboard({ credential, coordination, access, change, onSessionLost, takeSearchFocus }: {
  credential: ProjectReadCredential; coordination: TabCoordination; access: KnowledgeAccess;
  change: KnowledgeChange; onSessionLost?: () => void;
  /** True once after the view was opened to search: its search field takes the focus. */
  takeSearchFocus: () => boolean;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useEditorMode();
  const [notice, setNotice] = useState(false);
  const [readerExpanded, setReaderExpanded] = useState(false);
  const focusReaderAfterSaveRef = useRef(false);
  const actionRef = useRef<HTMLButtonElement>(null);
  const editorTriggerRef = useRef<HTMLButtonElement | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const token = useKnowledgeSession(credential, coordination, onSessionLost);
  const model = useKnowledge(token, change, access);
  const { selection, identity, projects, filters } = model;
  const locationSearch = useSyncExternalStore(subscribeLocation, locationSnapshot, serverLocationSnapshot);
  const returnSearchHref = identity && selection.tab !== "memory"
    ? memoryReturnHref(new URLSearchParams(locationSearch), identity.principal.id, selection.projectId) : "";
  const detail = model.detail?.id === selection.recordId && model.detail.projectId === selection.projectId
    && ((selection.tab === "backlog" && "description" in model.detail) || (selection.tab === "discussions" && "body" in model.detail)) ? model.detail : null;
  const { returnToRow, openReplyPage, forgetReplyPage } = useReaderFocus({ model, detail, workspaceRef, readerRef });
  useEffect(() => {
    const node = workspaceRef.current;
    if (!node) return;
    const measure = () => node.style.setProperty("--knowledge-top", `${node.getBoundingClientRect().top + window.scrollY}px`);
    measure(); window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [identity]);

  const project = model.project?.id === selection.projectId ? model.project : undefined;
  const writable = Boolean(project?.writable && project.status === "active");
  // Hints from the session description only; the controller decides each approval and export.
  // An archived or not yet loaded project offers no approval and no explanation of the session's permissions.
  const approval = identity && project?.status === "active" ? approvalHint(identity, selection.projectId) : "unavailable";
  const exportable = identity ? exportHint(identity, selection.projectId) : false;
  const closeEditor = () => setMode(null);
  const openEditor = (next: EditorMode, trigger: HTMLButtonElement) => { editorTriggerRef.current = trigger; setMode(next); setNotice(false); };
  const navigate = (tab: KnowledgeTab, recordId = "", projectId = selection.projectId, replyId = "", fromSearch = false) => {
    forgetReplyPage();
    closeEditor(); setNotice(false); setReaderExpanded(false); model.select({ tab, recordId, projectId, replyId });
    if (!fromSearch && (tab !== "memory" || projectId !== selection.projectId)) {
      const url = new URL(window.location.href); clearMemorySearch(url.searchParams); window.history.replaceState(null, "", url);
    }
  };
  const backToSearch = () => navigate("memory", "", selection.projectId, "", true);
  const closeReader = () => {
    if (returnSearchHref) { backToSearch(); return; }
    returnToRow(selection.recordId); navigate(selection.tab);
  };
  const closeOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (selection.tab !== "memory" && selection.recordId && closesReader(event)) closeReader();
  };
  const applyFilters = (next: KnowledgeFilters) => { navigate(selection.tab); model.setFilters(next); };
  const clearFilters = () => { applyFilters({ activeOnly: true }); document.getElementById("knowledge-query")?.focus(); };

  // A refused session is reported to its owner; the view offers only a refresh with the same session.
  if (model.sessionError) return <div className="max-w-xl space-y-4">
    <Alert variant="destructive"><AlertDescription>{t(access === "installation" ? "knowledge.installationAccessRejected" : access === "account" ? "knowledge.accountAccessRejected" : "knowledge.openAccessRejected")}</AlertDescription></Alert>
    <Button variant="outline" onClick={model.reload}><RefreshCw aria-hidden />{t("knowledge.refresh")}</Button>
  </div>;
  if (!identity) return model.error ? <ViewFailed title={t("knowledge.loadFailed")} onRetry={model.reload} /> : <ViewLoading shape="table" label={t("knowledge.loading")} />;

  const tasks = selection.tab === "backlog";
  const scope = `${credentialKey(token)}:${identity.principal.id}:${selection.projectId}`;
  const editorReady = Boolean(mode && (mode === "task" || mode === "thread" || detail));
  // The open editor tells about a failed read by itself; the reader tells when its record is missing.
  const failed = model.error && !editorReady && (!selection.recordId || Boolean(detail));
  const failedInList = failed && !selection.recordId && !model.rows.items.length;
  return <div ref={workspaceRef} onKeyDown={closeOnEscape} className="flex min-w-0 flex-col gap-3 lg:h-[calc(100dvh-var(--knowledge-top,220px)-1.5rem)] lg:min-h-96" data-knowledge-workspace>
    <ProjectBar model={model} onNavigate={(tab, projectId) => navigate(tab, "", projectId)} />
    {/* Without a selected project a failed read (discovery or identity) is the one alert; the help needs a listing that answered empty. */}
    {!selection.projectId && (model.error ? <ViewFailed title={t("knowledge.loadFailed")} onRetry={model.reload} />
      : !projects.items.length && <p className="max-w-prose text-sm text-muted-foreground">{t("knowledge.noProjectsHelp")}</p>)}
    {notice && <p role="status" className="text-sm text-success-foreground">{t("knowledge.saved")}</p>}
    {selection.tab === "memory" ? selection.projectId && <MemoryPanel key={scope} token={token} access={access} principalId={identity.principal.id} projectId={selection.projectId} recordId={selection.recordId}
      writable={writable} approval={approval} changeVersion={model.refreshVersion} takeSearchFocus={takeSearchFocus} onSelect={(tab, id, replyId, fromSearch) => navigate(tab, id, selection.projectId, replyId, fromSearch)} /> : selection.projectId && <>
      <div className={cn("shrink-0 space-y-2", selection.recordId && "hidden lg:block")}>
        {project && !writable && <p className="text-sm text-muted-foreground">{t("knowledge.readOnly")}</p>}
        <RecordToolbar key={`${selection.projectId}:${selection.tab}`} tasks={tasks} filters={filters} counts={model.counts} onApply={applyFilters} onClear={clearFilters}>
          <Button ref={actionRef} className="ml-auto" variant={selection.recordId ? "outline" : "default"} disabled={!writable} onClick={event => openEditor(tasks ? "task" : "thread", event.currentTarget)}>
            <Plus aria-hidden />{t(tasks ? "knowledge.addTask" : "knowledge.addDiscussion")}
          </Button>
        </RecordToolbar>
      </div>
      {failed && !failedInList && <ViewFailed title={t("knowledge.loadFailed")} onRetry={model.reload} />}
      <div className={cn("grid min-w-0 flex-1 grid-cols-1 rounded-lg border lg:min-h-0 lg:overflow-hidden", selection.recordId && !readerExpanded && "lg:grid-cols-[minmax(320px,360px)_minmax(0,1fr)]")} data-knowledge-layout>
        <div className={cn("min-h-0 min-w-0 flex-col", !selection.recordId ? "flex" : readerExpanded ? "hidden" : "hidden lg:flex lg:border-r")} data-knowledge-list>
          <RecordList model={model} failed={failedInList} onOpen={recordId => navigate(selection.tab, recordId)}
            emptyAction={isNarrowed(filters) ? <Button size="sm" variant="outline" onClick={clearFilters}>{t("knowledge.clearFilters")}</Button> : undefined} />
        </div>
        <div className={cn("min-w-0 flex-col lg:min-h-0", selection.recordId ? "flex" : "hidden")} data-knowledge-detail>
          {selection.recordId && <ReaderBar expanded={readerExpanded} onExpandedChange={setReaderExpanded} onClose={closeReader}
            backLink={returnSearchHref ? <Button asChild variant="ghost"><a href={returnSearchHref} onClick={event => {
              if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
              event.preventDefault(); backToSearch();
            }}><ArrowLeft aria-hidden />{t("knowledge.backToSearch")}</a></Button> : undefined}>
            {detail && ("description" in detail
              ? <Button variant="outline" disabled={!writable} onClick={event => openEditor("edit", event.currentTarget)}><Pencil aria-hidden />{t("knowledge.edit")}</Button>
              : <>
                <Button variant="outline" disabled={!writable} onClick={event => openEditor("reply", event.currentTarget)}>{t("knowledge.reply")}</Button>
                <Button variant="ghost" disabled={!writable} onClick={event => openEditor("from_thread", event.currentTarget)}>{t("knowledge.fromThread")}</Button>
              </>)}
          </ReaderBar>}
          <div ref={readerRef} tabIndex={0} role="region" aria-label={t("knowledgeLayout.reader")} className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto lg:overscroll-contain" data-knowledge-detail-scroll>
            {detail ? <RecordReader record={detail} token={token} model={model} exportable={exportable} onReplyPage={openReplyPage} onNavigate={(tab, id, replyId) => navigate(tab, id, selection.projectId, replyId)} />
              : selection.recordId && <div className="p-4 sm:p-6">{model.error ? <ViewFailed title={t("knowledge.loadFailed")} onRetry={model.reload} /> : <ViewLoading shape="text" label={t("knowledge.loading")} />}</div>}
          </div>
        </div>
      </div>
      <AttachmentCapacity key={`capacity:${scope}`} token={token} projectId={selection.projectId} refreshVersion={model.refreshVersion} />
      <Dialog open={editorReady} onOpenChange={open => { if (!open) closeEditor(); }}>
        {mode && editorReady && <DialogContent className="sm:max-w-3xl" closeLabel={t("common.close")} aria-describedby={undefined} onCloseAutoFocus={event => {
          event.preventDefault();
          if (focusReaderAfterSaveRef.current) { focusReaderAfterSaveRef.current = false; readerRef.current?.focus(); return; }
          // A narrow screen hides the list's action while a record is open.
          [editorTriggerRef.current, actionRef.current, readerRef.current].find(node => node?.isConnected && node.getClientRects().length)?.focus();
        }}>
          <div className="flex min-h-7 items-center gap-2 pr-8">
            <DialogTitle>{t(EDITOR_TITLES[mode])}</DialogTitle>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={model.reload}><RefreshCw aria-hidden />{t("knowledge.refresh")}</Button>
          </div>
          {model.error && <Alert variant="destructive"><AlertDescription>{t("knowledge.loadFailed")}</AlertDescription></Alert>}
          <KnowledgeEditor key={`${scope}:${mode}:${mode === "task" || mode === "thread" ? "new" : selection.recordId}`} token={token} access={access} principalId={identity.principal.id} projectId={selection.projectId} mode={mode}
            record={mode === "thread" || mode === "task" ? undefined : detail ?? undefined} onCancel={closeEditor} onConflict={model.reload} onSaved={(recordId, tab) => {
              focusReaderAfterSaveRef.current = true; closeEditor(); setNotice(true);
              model.select({ ...selection, tab: tab ?? selection.tab, recordId: recordId ?? selection.recordId }); model.reload();
            }} />
        </DialogContent>}
      </Dialog>
    </>}
  </div>;
}

"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ViewLoading } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { KnowledgeInput, KnowledgePage } from "@/shared/contracts/knowledge";
import type { KnowledgeSearchHit } from "@/shared/contracts/knowledge-memory";
import { knowledgeRequest, type KnowledgeAccess, type KnowledgeCredential } from "./knowledge-client";
import type { KnowledgeApprovalHint } from "./knowledge-hints";
import { closesReader } from "./list-keyboard";
import { MemoryEditorDialog } from "./memory-editor-dialog";
import { MemoryList } from "./memory-list";
import { clearMemorySearch, defaultMemorySearch, memoryResultKey, memorySearchScope, readMemorySearch, writeMemorySearch, type MemorySearchState } from "./memory-navigation";
import { MemoryReader } from "./memory-reader";
import { isMemoryNarrowed, MemoryToolbar } from "./memory-toolbar";
import type { KnowledgeTab } from "./use-knowledge";

type MemoryPanelProps = {
  token: KnowledgeCredential; principalId: string; projectId: string; recordId: string; writable: boolean; changeVersion: number;
  /** Which approval control to offer, from the session description, or `unavailable` outside an active project; the controller decides each approval. */
  approval: KnowledgeApprovalHint | "unavailable";
  /** Selects the editors' draft storage: account principal keys, or the installation dashboard's draft session. */
  access: KnowledgeAccess;
  onSelect: (tab: KnowledgeTab, id: string, replyId?: string, fromSearch?: boolean) => void;
  /** True once after the view was opened to search. */
  takeSearchFocus: () => boolean;
};

/** The search over every kind of record and the reader of memories. The search stays while records open and close. */
export function MemoryPanel({ token, access, principalId, projectId, recordId, writable, approval, changeVersion, onSelect, takeSearchFocus }: MemoryPanelProps) {
  const { t } = useI18n();
  const [search, setSearch] = useState<MemorySearchState | null>(null);
  const [version, setVersion] = useState(0);
  const [readerExpanded, setReaderExpanded] = useState(false);
  /** The record that was open when a new memory was begun; another one closes the editor and keeps its draft. */
  const [addingOver, setAddingOver] = useState<string | null>(null);
  /** A write of the open memory is on its way or has an unknown outcome. */
  const [held, setHeld] = useState(false);
  const { page, state } = useMemorySearch({ token, projectId, search, version, changeVersion });
  const addRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const returnFocusKeyRef = useRef("");
  const previousRecordIdRef = useRef(recordId);
  const readAgain = useCallback(() => setVersion(value => value + 1), []);
  useEffect(() => {
    const sync = () => {
      const url = new URL(window.location.href);
      if (url.searchParams.has("memoryPrincipal") && !memorySearchScope(url.searchParams, principalId, projectId)) {
        clearMemorySearch(url.searchParams); window.history.replaceState(null, "", url);
      }
      setSearch(readMemorySearch(url.searchParams, principalId, projectId));
      returnFocusKeyRef.current = url.searchParams.get("memoryResult") ?? "";
    };
    sync(); window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, [principalId, projectId]);
  useEffect(() => {
    if (previousRecordIdRef.current && !recordId) returnFocusKeyRef.current = memoryResultKey("memory", previousRecordIdRef.current);
    previousRecordIdRef.current = recordId;
  }, [recordId]);
  useEffect(() => {
    if (recordId || !returnFocusKeyRef.current) return;
    const link = Array.from(listRef.current?.querySelectorAll<HTMLAnchorElement>("a[data-result-key]") ?? []).find(node => node.dataset.resultKey === returnFocusKeyRef.current);
    if (!link && state === "loading") return;
    link?.scrollIntoView({ block: "nearest" });
    (link ?? document.getElementById("memory-query"))?.focus({ preventScroll: true });
    returnFocusKeyRef.current = "";
  }, [recordId, page.items, state]);
  const searchShown = search !== null && !recordId;
  useEffect(() => { if (searchShown && takeSearchFocus()) document.getElementById("memory-query")?.focus(); }, [searchShown, takeSearchFocus]);

  if (!search) return <ViewLoading shape="table" label={t("knowledge.loading")} />;
  const changeSearch = (next: MemorySearchState) => {
    listRef.current?.scrollTo({ top: 0 });
    returnFocusKeyRef.current = "";
    const url = new URL(window.location.href);
    writeMemorySearch(url.searchParams, next, principalId, projectId);
    window.history.replaceState(null, "", url);
    setSearch(next);
  };
  const submitSearch = (next: MemorySearchState) => { changeSearch(next); readAgain(); };
  const clearFilters = () => { submitSearch(defaultMemorySearch); document.getElementById("memory-query")?.focus(); };
  const select = (tab: KnowledgeTab, id: string, replyId?: string, fromSearch?: boolean) => { setReaderExpanded(false); setAddingOver(null); onSelect(tab, id, replyId, fromSearch); };
  const openResult = (row: KnowledgeSearchHit) => {
    const url = new URL(window.location.href);
    writeMemorySearch(url.searchParams, search, principalId, projectId, memoryResultKey(row.kind, row.id));
    window.history.replaceState(null, "", url);
    select(row.kind === "memory" ? "memory" : row.kind === "task" ? "backlog" : "discussions", row.threadId ?? row.id, row.kind === "reply" ? row.id : undefined, true);
  };
  const closeReader = () => select("memory", "");
  const closeOnEscape = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!recordId || !closesReader(event)) return;
    event.preventDefault(); closeReader();
  };
  return <div className="flex min-h-0 flex-1 flex-col gap-3" onKeyDown={closeOnEscape}>
    <div className={cn("shrink-0", recordId && "hidden lg:block")}>
      <MemoryToolbar search={search} onSearch={submitSearch} onClear={clearFilters}>
        <Button ref={addRef} type="button" className="ml-auto" variant={recordId ? "outline" : "default"} disabled={!writable || held} onClick={() => setAddingOver(recordId)}><Plus aria-hidden />{t("knowledge.addMemory")}</Button>
      </MemoryToolbar>
    </div>
    <div className={cn("grid min-w-0 flex-1 grid-cols-1 rounded-lg border lg:min-h-0 lg:overflow-hidden", recordId && !readerExpanded && "lg:grid-cols-[minmax(320px,360px)_minmax(0,1fr)]")} data-memory-layout>
      <div className={cn("min-h-0 min-w-0 flex-col", !recordId ? "flex" : readerExpanded ? "hidden" : "hidden lg:flex lg:border-r")} data-memory-list>
        <MemoryList page={page} state={state} search={search} principalId={principalId} projectId={projectId} recordId={recordId} listRef={listRef}
          onRetry={readAgain} onPage={offset => changeSearch({ ...search, offset })} onOpen={openResult}
          emptyAction={isMemoryNarrowed(search) ? <Button size="sm" variant="outline" onClick={clearFilters}>{t("knowledge.clearFilters")}</Button> : undefined} />
      </div>
      {recordId && <MemoryReader key={recordId} token={token} access={access} principalId={principalId} projectId={projectId} recordId={recordId} writable={writable} approval={approval}
        changeVersion={changeVersion} version={version} expanded={readerExpanded} onExpandedChange={setReaderExpanded}
        onChanged={readAgain} onHold={setHeld} onSelect={id => select("memory", id)} onClose={closeReader} />}
    </div>
    <MemoryEditorDialog open={addingOver === recordId} trigger={() => addRef.current} token={token} access={access} principalId={principalId} projectId={projectId}
      onClose={() => setAddingOver(null)} onConflict={readAgain} onSaved={id => { readAgain(); select("memory", id); }} />
  </div>;
}

const noResults: KnowledgePage<KnowledgeSearchHit> = { items: [], nextOffset: null };

/** The current page of results; the previous one stays until the next arrives. */
function useMemorySearch({ token, projectId, search, version, changeVersion }: {
  token: KnowledgeCredential; projectId: string; search: MemorySearchState | null; version: number; changeVersion: number;
}) {
  const [answer, setAnswer] = useState<{ key: string; page: KnowledgePage<KnowledgeSearchHit>; failed: boolean }>({ key: "", page: noResults, failed: false });
  const input = search && JSON.stringify({
    projectId, query: search.query, offset: search.offset, includeInactive: search.inactive,
    ...(search.tag ? { tag: search.tag } : {}), ...(search.legacyId ? { legacyId: search.legacyId } : {}), ...(search.kind ? { kind: search.kind } : {}), ...(search.status ? { status: search.status } : {}),
  });
  const key = `${version}:${changeVersion}:${input}`;
  useEffect(() => {
    if (!input) return;
    const abort = new AbortController();
    void knowledgeRequest<KnowledgePage<KnowledgeSearchHit>>(token, "search", JSON.parse(input) as KnowledgeInput<"search">, abort.signal)
      .then(page => { if (!abort.signal.aborted) setAnswer({ key, page, failed: false }); })
      .catch(() => { if (!abort.signal.aborted) setAnswer({ key, page: noResults, failed: true }); });
    return () => abort.abort();
  }, [token, input, key]);
  const state = answer.key !== key ? "loading" as const : answer.failed ? "failed" as const : "ready" as const;
  return { page: answer.page, state };
}

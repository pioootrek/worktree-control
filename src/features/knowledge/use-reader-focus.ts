"use client";

import { useEffect, useRef, type RefObject } from "react";
import type { KnowledgeTask, KnowledgeThread } from "@/shared/contracts/knowledge";
import type { useKnowledge } from "./use-knowledge";

const noRecord = { id: "", projectId: "", tab: "" };

/**
 * Where the focus goes as records open and close: to the heading on a narrow
 * screen, to the cited reply, to the first reply of another page, and back to
 * the row that opened the record.
 */
export function useReaderFocus({ model, detail, workspaceRef, readerRef }: {
  model: ReturnType<typeof useKnowledge>; detail: KnowledgeTask | KnowledgeThread | null;
  workspaceRef: RefObject<HTMLDivElement | null>; readerRef: RefObject<HTMLDivElement | null>;
}) {
  const { selection, identity, replies, rows, loading, error, setReplyOffset } = model;
  const principalId = identity?.principal.id ?? "";
  const returnFocusIdRef = useRef("");
  // `pending` marks a narrow-screen record remembered as the return target before its reader heading took focus.
  const focusedMobileRecordRef = useRef<{ id: string; projectId: string; tab: string; pending?: boolean }>(noRecord);
  const focusedReplyRef = useRef<{ key: string; node: HTMLElement } | null>(null);
  const pendingReplyPageRef = useRef<{ scope: string; offset: number } | null>(null);

  useEffect(() => { readerRef.current?.scrollTo({ top: 0 }); }, [readerRef, selection.recordId, selection.projectId, selection.tab]);
  useEffect(() => {
    if (!selection.replyId || !detail || replies.targetFound !== true || !replies.items.some(reply => reply.id === selection.replyId)) return;
    const key = `${principalId}\0${selection.projectId}\0${selection.recordId}\0${selection.replyId}`;
    const node = Array.from(readerRef.current?.querySelectorAll<HTMLElement>("[data-reply-id]") ?? []).find(item => item.dataset.replyId === selection.replyId);
    if (!node || (focusedReplyRef.current?.key === key && focusedReplyRef.current.node === node)) return;
    focusedReplyRef.current = { key, node };
    focusedMobileRecordRef.current = { id: selection.recordId, projectId: selection.projectId, tab: selection.tab };
    node.scrollIntoView({ block: "start" });
    node.focus({ preventScroll: true });
  }, [readerRef, detail, principalId, replies, selection.projectId, selection.recordId, selection.replyId, selection.tab]);
  useEffect(() => { if (!selection.replyId) focusedReplyRef.current = null; }, [selection.replyId]);
  useEffect(() => {
    const pending = pendingReplyPageRef.current;
    if (!pending) return;
    const scope = `${principalId}\0${selection.projectId}\0${selection.recordId}`;
    if (pending.scope !== scope || selection.tab !== "discussions" || selection.replyId || error) {
      pendingReplyPageRef.current = null;
      return;
    }
    if (loading || !detail || replies.offset !== pending.offset) return;
    const node = readerRef.current?.querySelector<HTMLElement>("[data-reply-id]")
      ?? readerRef.current?.querySelector<HTMLElement>("[data-replies-heading]");
    pendingReplyPageRef.current = null;
    node?.scrollIntoView({ block: "start" });
    node?.focus({ preventScroll: true });
  }, [readerRef, detail, principalId, error, loading, replies, selection.projectId, selection.recordId, selection.replyId, selection.tab]);
  useEffect(() => {
    const focused = focusedMobileRecordRef.current;
    if (selection.recordId && !selection.replyId && (focused.pending || focused.id !== selection.recordId || focused.projectId !== selection.projectId || focused.tab !== selection.tab) && window.matchMedia("(max-width: 1023px)").matches) {
      // Remember the record at once, so browser Back before the read lands can still return focus to its link.
      if (detail) readerRef.current?.querySelector<HTMLElement>("h3")?.focus();
      focusedMobileRecordRef.current = { id: selection.recordId, projectId: selection.projectId, tab: selection.tab, ...(detail ? {} : { pending: true }) };
    } else if (!selection.recordId) {
      const previous = focusedMobileRecordRef.current;
      if (previous.id && (previous.projectId !== selection.projectId || previous.tab !== selection.tab)) {
        returnFocusIdRef.current = "";
        focusedMobileRecordRef.current = noRecord;
        return;
      }
      const targetId = returnFocusIdRef.current || previous.id;
      if (!targetId) return;
      const link = Array.from(workspaceRef.current?.querySelectorAll<HTMLAnchorElement>("[data-knowledge-list] a[data-record-id]") ?? []).find(node => node.dataset.recordId === targetId);
      if (link || !loading) {
        (link ?? document.getElementById("knowledge-query"))?.focus({ preventScroll: true });
        returnFocusIdRef.current = "";
        focusedMobileRecordRef.current = noRecord;
      }
    }
  }, [workspaceRef, readerRef, selection.recordId, selection.replyId, selection.projectId, selection.tab, detail, rows.items, loading]);

  return {
    /** The record is about to close; its row takes the focus. */
    returnToRow: (recordId: string) => { returnFocusIdRef.current = recordId; },
    openReplyPage: (offset: number) => {
      pendingReplyPageRef.current = { scope: `${principalId}\0${selection.projectId}\0${selection.recordId}`, offset };
      setReplyOffset(offset);
    },
    forgetReplyPage: () => { pendingReplyPageRef.current = null; },
  };
}

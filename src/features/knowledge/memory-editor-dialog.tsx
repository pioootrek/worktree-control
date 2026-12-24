"use client";

import { useRef } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useI18n } from "@/i18n/provider";
import type { KnowledgeMemory } from "@/shared/contracts/knowledge-memory";
import { knowledgeDraftIdentity } from "./installation-draft-session";
import type { KnowledgeAccess, KnowledgeCredential } from "./knowledge-client";
import { MemoryEditor } from "./memory-editor";

/** The editor of a new memory, or of `record`. Closing returns the focus to `trigger`; a save moves it to the reader. */
export function MemoryEditorDialog({ open, trigger, token, access, principalId, projectId, record, onClose, onConflict, onSaved }: {
  open: boolean; trigger: () => HTMLElement | null;
  token: KnowledgeCredential; access: KnowledgeAccess; principalId: string; projectId: string; record?: KnowledgeMemory;
  onClose: () => void; onConflict: () => void; onSaved: (id: string) => void;
}) {
  const { t } = useI18n();
  const savedRef = useRef(false);
  const heading = () => document.querySelector<HTMLElement>("[data-memory-detail] h3");
  return <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }}>
    {open && <DialogContent className="sm:max-w-3xl" closeLabel={t("common.close")} aria-describedby={undefined} onCloseAutoFocus={event => {
      event.preventDefault();
      if (savedRef.current) {
        savedRef.current = false;
        requestAnimationFrame(() => (heading() ?? document.querySelector<HTMLElement>("[data-memory-detail]"))?.focus());
        return;
      }
      const opener = trigger();
      (opener?.isConnected && opener.getClientRects().length ? opener : heading() ?? document.getElementById("memory-query"))?.focus();
    }}>
      <DialogTitle>{t(record ? "knowledge.editMemory" : "knowledge.addMemory")}</DialogTitle>
      <MemoryEditor key={knowledgeDraftIdentity({ kind: "memory", principalId, projectId, recordId: record?.id })} token={token} access={access} principalId={principalId} projectId={projectId} record={record}
        onClose={onClose} onConflict={onConflict} onSaved={id => { savedRef.current = true; onSaved(id); }} />
    </DialogContent>}
  </Dialog>;
}

"use client";

import { DiffView, FieldDiffView } from "@/components/diff-view";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";

/** What an editor compares: every field in the words its reader sees, and the text by itself. */
export interface ConflictVersion { fields: Record<string, string>; body: string }

/**
 * Another person saved first: the saved version against the draft, then the
 * choice. The draft stays until its owner discards it here or saves it.
 */
export function RecordConflict({ revision, saved, draft, note, busy, rebaseDisabled = false, onRebase, onDiscard }: {
  /** The saved revision, or null while the editor knows no newer one. */
  revision: number | null;
  saved: ConflictVersion; draft: ConflictVersion; note?: string;
  busy: boolean; rebaseDisabled?: boolean; onRebase: () => void; onDiscard: () => void;
}) {
  const { t } = useI18n();
  const sides = { beforeLabel: t("knowledge.savedVersion", { revision: revision ?? 0 }), afterLabel: t("knowledge.yourDraft") };
  const fieldsDiffer = Object.keys(draft.fields).some(name => draft.fields[name] !== saved.fields[name]);
  const bodyDiffers = draft.body !== saved.body;
  return <div className="space-y-3" data-record-conflict>
    {revision !== null && <>
      {fieldsDiffer && <FieldDiffView label={t("knowledge.changedFields")} {...sides} before={saved.fields} after={draft.fields} />}
      {bodyDiffers && <DiffView label={t("knowledge.changedBody")} {...sides} before={saved.body} after={draft.body} />}
      {!fieldsDiffer && !bodyDiffers && <p className="text-sm">{t("knowledge.draftMatches")}</p>}
    </>}
    {note && <p className="text-sm text-muted-foreground">{note}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" variant="outline" disabled={busy || rebaseDisabled} onClick={onRebase}>{t("knowledge.rebaseDraft")}</Button>
      <Button type="button" variant="ghost" disabled={busy} onClick={onDiscard}>{t("knowledge.discardDraft")}</Button>
    </div>
  </div>;
}

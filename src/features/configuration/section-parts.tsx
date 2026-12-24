"use client";

import { AlertTriangle, LoaderCircle } from "lucide-react";
import type { ReactNode } from "react";

import { FieldDiffView } from "@/components/diff-view";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { DiffRecord } from "@/lib/diff";
import { useI18n } from "@/i18n/provider";

/** A refused or failed request, in fixed localized text. */
export function FailureNotice({ message }: { message: string | null }) {
  if (message === null) return null;
  return (
    <Alert variant="destructive" data-dialog-failure>
      <AlertTriangle aria-hidden /><AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

/** What a save changes, and when the server takes it. */
export function ChangePreview({ note, ...diff }: {
  before: DiffRecord;
  after: DiffRecord;
  masked?: readonly string[];
  fieldLabel?: (name: string) => string;
  /** When the change reaches the server; left out when the section already says that the server blocks the save. */
  note: string | null;
}) {
  const { t } = useI18n();
  return (
    <div className="grid gap-2" data-change-preview>
      <FieldDiffView label={t("configuration.changes")} {...diff} />
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

/** Settings changed elsewhere under the user's draft: theirs against yours, and the choice between them. */
export function DraftConflict({ theirs, mine, fieldLabel, onTakeTheirs, onKeepMine }: {
  theirs: DiffRecord;
  mine: DiffRecord;
  fieldLabel?: (name: string) => string;
  onTakeTheirs: () => void;
  onKeepMine: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="grid gap-2" data-draft-conflict>
      <Alert variant="warning"><AlertTriangle aria-hidden /><AlertDescription>{t("configuration.conflict")}</AlertDescription></Alert>
      <FieldDiffView label={t("configuration.conflictLabel")} beforeLabel={t("configuration.theirs")} afterLabel={t("configuration.yours")}
        before={theirs} after={mine} fieldLabel={fieldLabel} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={onTakeTheirs}>{t("configuration.takeTheirs")}</Button>
        <Button type="button" size="sm" variant="outline" onClick={onKeepMine}>{t("configuration.keepMine")}</Button>
      </div>
    </div>
  );
}

export const Busy = () => <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />;

/** The end of a section's form: what is there, then the buttons, with the save last. */
export function FormActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center justify-end gap-2">{children}</div>;
}

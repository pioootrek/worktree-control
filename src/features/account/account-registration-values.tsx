"use client";

import { FormEvent, useId, useState } from "react";
import { KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { UNKNOWN_ACCESS } from "@/features/configuration/configuration-model";
import { useConfigurationSession } from "@/features/configuration/use-configuration-session";
import { AccountProfileValues } from "@/features/account/account-profile-values";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import { registrationId as registrationIdField } from "@/shared/contracts/configuration-fields";

/**
 * Literal values of a registration the account names by its ID (D3-6, authorization contract §4.2). A secrets-only
 * account holds `secrets:*` without `project:read`, so `project.list` and `project.status` show it no project and
 * no registration; this section is its way to the values, whatever the list shows.
 *
 * Nothing is requested for the typed target except the values operations themselves (`profile.values_read`,
 * `config.environment_values_read`, `profile.values_set`, `config.environment_values_set`), and only on the
 * account's explicit request inside `AccountProfileValues`: no `project.status`, no `config.read`, no
 * `session.describe`. The account's permissions on the target are therefore unknown, so reading and writing
 * without reading are both offered and the controller decides each; the server's phase and the mapping version
 * are unknown too, so the stop hint always shows and a write carries no mapping expectation.
 *
 * Closing the section, editing the ID, opening another ID, leaving the tab or changing the session drops what was
 * read and aborts a read on its way. Nothing restarts the server and nothing is stored.
 */
export function AccountRegistrationValues({ credential, coordination, onSessionLost }: {
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const headingId = `${id}-heading`;
  const sectionId = `${id}-section`;
  const [open, setOpen] = useState(false);
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-3 rounded-xl border border-border bg-card/30 p-4 sm:p-5" data-account-registration-values>
      <h3 id={headingId} className="text-sm font-medium">{t("accountValues.title")}</h3>
      <p className="min-w-0 text-xs text-muted-foreground">{t("accountValues.hint")}</p>
      <Button variant="outline" size="sm" className="w-fit" aria-expanded={open} aria-controls={open ? sectionId : undefined}
        data-registration-values-toggle onClick={() => setOpen(shown => !shown)}>
        <KeyRound aria-hidden className="size-4" />{t(open ? "accountValues.hide" : "accountValues.show")}
      </Button>
      {/* Unmounted when closed: the target, its session and everything read go with it. */}
      {open && <RegistrationValuesForm id={sectionId} credential={credential} coordination={coordination} onSessionLost={onSessionLost} />}
    </section>
  );
}

function RegistrationValuesForm({ id, credential, coordination, onSessionLost }: {
  id: string;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t } = useI18n();
  const inputId = `${id}-registration`;
  const invalidId = `${id}-invalid`;
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);
  /** The registration whose values are shown; null until the account opens one. */
  const [target, setTarget] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = typed.trim();
    if (value === "") return;
    if (!registrationIdField.safeParse(value).success) {
      setInvalid(true);
      setTarget(null);
      return;
    }
    setInvalid(false);
    setTarget(value);
  };

  return (
    <div id={id} className="grid min-w-0 gap-3">
      <form className="flex min-w-0 flex-wrap items-end gap-2" onSubmit={submit} data-registration-values-form>
        <div className="min-w-0 space-y-1.5 sm:w-80">
          <Label htmlFor={inputId}>{t("accountValues.registrationId")}</Label>
          <Input id={inputId} value={typed} autoComplete="off" spellCheck={false} className="font-mono" maxLength={160}
            aria-invalid={invalid || undefined} aria-describedby={invalid ? invalidId : undefined} data-registration-values-id
            onChange={event => {
              // Another ID closes the shown one: its values are dropped and a read on its way is ignored.
              setTyped(event.target.value);
              setTarget(null);
              setInvalid(false);
            }} />
        </div>
        <Button type="submit" variant="outline" disabled={typed.trim() === ""} data-registration-values-open>
          {t("accountValues.open")}
        </Button>
      </form>
      {invalid && <p id={invalidId} className="text-xs text-destructive" data-registration-values-invalid>{t("accountValues.invalid")}</p>}
      {/* Keyed by the ID: another target mounts a fresh editor and session, so nothing of the last one shows. */}
      {target !== null && (
        <RegistrationValuesTarget key={target} registrationId={target} credential={credential} coordination={coordination} onSessionLost={onSessionLost} />
      )}
    </div>
  );
}

/**
 * One typed target with its own configuration session: unmounting it retires the session, so a write still on its
 * way reports nothing to a later target.
 */
function RegistrationValuesTarget({ registrationId, credential, coordination, onSessionLost }: {
  registrationId: string;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<string | null>(null);
  // Nothing here reads structure or status, so a change asks for nothing again: the values editor keeps its receipt.
  const session = useConfigurationSession({ credential, tab: coordination, notify: setNotice, onChanged: () => {}, onSessionLost });
  return (
    <div className="grid min-w-0 gap-3 rounded-md border border-border/70 p-3" data-registration-values-target={registrationId}>
      <p className="min-w-0 break-all font-mono text-xs text-muted-foreground">{t("accountValues.target", { registrationId })}</p>
      <AccountProfileValues registrationId={registrationId} mappingVersion={null} phase={null} session={session} access={UNKNOWN_ACCESS} />
      {notice && <p role="status" className="text-sm" data-registration-values-notice>{notice}</p>}
    </div>
  );
}

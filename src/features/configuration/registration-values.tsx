"use client";

import { KeyRound } from "lucide-react";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import type { Hint } from "@/features/projects/project-management-model";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import { registrationId as registrationIdField } from "@/shared/contracts/configuration-fields";
import { UNKNOWN_ACCESS, type ConfigurationAccess } from "./configuration-model";
import { ProfileValues } from "./profile-values";
import { useConfigurationSession } from "./use-configuration-session";

interface Sender {
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  /** What the session may do with values in at least one project; which registrations that covers is not known here. */
  access: { read: Hint; write: Hint };
}

/**
 * Literal values of a registration named by its ID (authorization contract §4.2). A role with `secrets:*` alone lists no
 * project and no registration, so this is its way to the values.
 *
 * Nothing is requested for the typed target except the values operations, and only when the user asks: no
 * `project.status`, no `config.read`, no `session.describe`. The controller therefore decides whether this registration
 * is one of those the session may read or write; its phase and mapping version are unknown too, so the stop hint always
 * shows and a write carries no mapping expectation.
 *
 * Closing the section, editing the ID, opening another one, leaving the view or changing the session drops what was
 * read and aborts a read on its way. Nothing restarts the server and nothing is stored.
 */
export function RegistrationValues({ startsOpen, ...sender }: Sender & {
  /** Open from the start, where it is all the page has. */
  startsOpen: boolean;
}) {
  const { t } = useI18n();
  const id = useId();
  const [open, setOpen] = useState(startsOpen);
  return (
    <section aria-labelledby={`${id}-heading`} className="grid min-w-0 gap-3" data-account-registration-values>
      <h2 id={`${id}-heading`} className="text-base font-semibold">{t("accountValues.title")}</h2>
      <p className="max-w-prose text-sm text-muted-foreground">{t("accountValues.hint")}</p>
      <Button variant="outline" size="sm" className="w-fit" aria-expanded={open} aria-controls={open ? id : undefined}
        data-registration-values-toggle onClick={() => setOpen(shown => !shown)}>
        <KeyRound aria-hidden />{t(open ? "accountValues.hide" : "accountValues.show")}
      </Button>
      {/* Unmounted when closed: the target, its session and everything read go with it. */}
      {open && <RegistrationValuesForm id={id} {...sender} />}
    </section>
  );
}

function RegistrationValuesForm({ id, ...sender }: Sender & { id: string }) {
  const { t } = useI18n();
  const inputId = `${id}-registration`;
  const invalidId = `${id}-invalid`;
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);
  /** The registration whose values are shown; null until the user opens one. */
  const [target, setTarget] = useState<string | null>(null);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = typed.trim();
    if (value === "") return;
    const valid = registrationIdField.safeParse(value).success;
    setInvalid(!valid);
    setTarget(valid ? value : null);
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
        <Button type="submit" variant="outline" disabled={typed.trim() === ""} data-registration-values-open>{t("accountValues.open")}</Button>
      </form>
      {invalid && <p id={invalidId} className="text-xs text-destructive" data-registration-values-invalid>{t("accountValues.invalid")}</p>}
      {/* Keyed by the ID: another target mounts a fresh editor and session, so nothing of the last one shows. */}
      {target !== null && <RegistrationValuesTarget key={target} registrationId={target} {...sender} />}
    </div>
  );
}

/** One typed target with its own configuration session: a write still on its way reports nothing to a later target. */
function RegistrationValuesTarget({ registrationId, credential, coordination, onSessionLost, access }: Sender & { registrationId: string }) {
  const { t } = useI18n();
  const [notice, setNotice] = useState<string | null>(null);
  // Nothing here reads structure or status, so a change asks for nothing again: the values editor keeps its receipt.
  const session = useConfigurationSession({ credential, tab: coordination, notify: setNotice, onChanged: () => {}, onSessionLost });
  const may: ConfigurationAccess = { ...UNKNOWN_ACCESS, valuesRead: hereUnknown(access.read), valuesWrite: hereUnknown(access.write) };
  return (
    <div className="grid min-w-0 gap-3 rounded-lg border p-3" data-registration-values-target={registrationId}>
      <p className="min-w-0 break-all font-mono text-xs text-muted-foreground">{t("accountValues.target", { registrationId })}</p>
      <ProfileValues registrationId={registrationId} mappingVersion={null} phase={null} session={session} access={may} />
      {notice && <p role="status" className="text-sm" data-registration-values-notice>{notice}</p>}
    </div>
  );
}

/** A permission no project grants is denied for every ID; one that some project grants may not cover this one. */
const hereUnknown = (hint: Hint): Hint => (hint === "denied" ? "denied" : "unknown");

"use client";

import { Fragment, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useI18n } from "@/i18n/provider";
import { registrationId as registrationIdField } from "@/shared/contracts/configuration-fields";

/** Names a registration the session does not list. What is shown for it is dropped when the typed ID changes. */
export function RegistrationIdForm({ id, openLabel, children }: {
  id: string;
  openLabel: string;
  children: (registrationId: string) => ReactNode;
}) {
  const { t } = useI18n();
  const inputId = `${id}-registration`;
  const invalidId = `${id}-invalid`;
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);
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
              setTyped(event.target.value);
              setTarget(null);
              setInvalid(false);
            }} />
        </div>
        <Button type="submit" variant="outline" disabled={typed.trim() === ""} data-registration-values-open>{openLabel}</Button>
      </form>
      {invalid && <p id={invalidId} className="text-xs text-destructive" data-registration-values-invalid>{t("accountValues.invalid")}</p>}
      {/* Keyed by the ID: another target mounts anew, so nothing of the last one shows. */}
      {target !== null && <Fragment key={target}>{children(target)}</Fragment>}
    </div>
  );
}

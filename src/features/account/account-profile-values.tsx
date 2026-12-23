"use client";

import { FormEvent, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Eye, EyeOff, LoaderCircle, PencilLine, Plus, Undo2, X } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  invalidLiterals, nextValuesDraft, offered, serverActive, settleValues, valuesPatch,
  type ConfigurationAccess, type ValuesDraft,
} from "@/features/configuration/configuration-model";
import { revisionConflict, type ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { useI18n } from "@/i18n/provider";
import type { RuntimePhase } from "@/shared/contracts";

/**
 * Literal values of one profile: `read` is what the values read gave, or null when the account writes without
 * reading; `edits` the user's changes (a string to set, `null` to unset); `added` the names typed in; `draft` the
 * identity of this edit, which keys the write instead of the literals. `revision` is the configuration revision the
 * active profile's values were read at, which its write carries; null for a named profile and for a write without
 * reading, whose target the account names itself.
 */
interface Values {
  owner: unknown; profile: string | null; read: Record<string, string> | null; edits: ValuesDraft; added: string[]; draft: string;
  revision: number | null;
}

const has = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);

/**
 * Literal values of one registration without its structure (D3-6, authorization contract §4.2): the path of an
 * account that holds `secrets:read` or `secrets:write` but not `config:read`. Nothing here sends `config.read`.
 * The account types the profile it means, or leaves the name empty for the active profile. Values are read only on
 * its explicit request (`profile.values_read` or `config.environment_values_read`); an account that may write but
 * not read starts from an empty editor instead and sees nothing. A write is a patch of the changed names only
 * (`profile.values_set` or `config.environment_values_set`): an empty field is the empty string, and unsetting a
 * literal is its own explicit control. The active profile is not named in its write, so after a read the write
 * carries the revision read (`expectedRevision`): when another session has selected another profile or changed the
 * configuration since, the controller refuses it (`revision_conflict`) instead of writing what was read of one
 * profile into another; the refusal says to read the values again, and nothing is resent on a newer revision. A
 * write without reading carries no revision, and a named profile's write names its target. A variable the read did
 * not show can be added by typing its name; the controller refuses a name the profile does not declare. Values are dropped, and a read still on its way is
 * ignored, when the section closes, the profile name changes, the values are hidden or the session changes.
 * While a request is pending the values cannot be edited, so a confirmed write never overwrites a later edit.
 * Nothing restarts the server. A refusal is shown here, in fixed localized text. When the read hint is unknown (a
 * registration typed by ID, whose project the account may not see), writing without reading is offered beside the
 * read, and the controller decides both.
 */
export function AccountProfileValues({ registrationId, mappingVersion, phase, session, access }: {
  registrationId: string;
  mappingVersion: number | null;
  /** The registration's phase, or null when it is not shown (a registration typed by ID): the stop hint then always shows. */
  phase: RuntimePhase | null;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
}) {
  const { t } = useI18n();
  const id = useId();
  const [profileName, setProfileName] = useState("");
  const [values, setValues] = useState<Values | null>(null);
  const [newName, setNewName] = useState("");
  const [pending, setPending] = useState<"read" | "write" | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Advanced whenever shown values must go; a read that answers after it shows nothing. */
  const epoch = useRef(0);
  const reading = useRef<AbortController | null>(null);
  const readable = offered(access.valuesRead);
  const writable = offered(access.valuesWrite);
  const target = profileName.trim() === "" ? null : profileName.trim();
  // Values show only for the session that read them and while the hint allows reading them.
  const shown = values !== null && values.owner === session?.owner && values.profile === target && (values.read === null || readable) ? values : null;
  const names = shown ? [...(shown.read ? Object.keys(shown.read) : []), ...shown.added] : [];
  const patch: Record<string, string | null> = !shown ? {}
    : shown.read !== null ? valuesPatch(shown.read, shown.edits, names)
    // Written without reading: every edit is sent as typed, since nothing is known of the current literals.
    : Object.fromEntries(Object.entries(shown.edits).filter(([name]) => names.includes(name)));
  const invalid = invalidLiterals(patch);
  const mapping = mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion };
  // Values are not edited while a request is pending: a confirmed write settles them.
  const locked = pending !== null;

  const drop = () => {
    epoch.current += 1;
    reading.current?.abort();
    reading.current = null;
    setValues(null);
  };
  useEffect(() => () => { epoch.current += 1; reading.current?.abort(); }, []);

  const read = async () => {
    if (!session) return setError(t("dashboard.sessionPending"));
    const asked = epoch.current;
    const controller = new AbortController();
    reading.current?.abort();
    reading.current = controller;
    const profile = target;
    setPending("read");
    setError(null);
    try {
      const result = profile === null
        ? await session.read("config.environment_values_read", { registrationId }, controller.signal)
        : await session.read("profile.values_read", { registrationId, name: profile }, controller.signal);
      if (asked !== epoch.current || controller.signal.aborted) return;
      // Only the active profile's write carries the revision read: it alone does not name its target.
      setValues({ owner: session.owner, profile, read: { ...result.values }, edits: {}, added: [], draft: nextValuesDraft(), revision: profile === null ? result.revision : null });
    } catch (cause) {
      if (asked !== epoch.current || controller.signal.aborted) return;
      setValues(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (reading.current === controller) reading.current = null;
      setPending(null);
    }
  };

  const writeBlind = () => {
    drop();
    setError(null);
    setValues({ owner: session?.owner, profile: target, read: null, edits: {}, added: [], draft: nextValuesDraft(), revision: null });
  };

  const edit = (name: string, value: string | null) => {
    if (locked) return;
    setValues(state => state && { ...state, edits: { ...state.edits, [name]: value }, draft: nextValuesDraft() });
  };
  const undo = (name: string) => {
    if (locked) return;
    setValues(state => {
      if (!state) return state;
      const edits = { ...state.edits };
      delete edits[name];
      return { ...state, edits, draft: nextValuesDraft() };
    });
  };

  const add = () => {
    const name = newName.trim();
    if (locked || !shown || name === "" || names.includes(name)) return;
    setValues({ ...shown, added: [...shown.added, name], draft: nextValuesDraft() });
    setNewName("");
  };

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!session || !shown || Object.keys(patch).length === 0 || invalid.length > 0) return;
    setPending("write");
    setError(null);
    const { owner, profile, draft, revision } = shown;
    const sent = patch;
    let receipt: number | null = null;
    try {
      // The intent is this draft's identity, so a held idempotency key never keeps a literal.
      if (profile === null) {
        // The revision this draft was read at, never a newer one: a retry of the same draft is refused as the first was.
        const expected = revision === null ? {} : { expectedRevision: revision };
        const result = await session.write("config.environment_values_set", { registrationId, ...mapping, values: sent, ...expected },
          t("accountConfiguration.valuesSavedActive"), { registrationId, name: null, draft, revision });
        receipt = result.revision;
      } else {
        await session.write("profile.values_set", { registrationId, ...mapping, name: profile, values: sent },
          t("accountConfiguration.valuesSaved", { profile }), { registrationId, name: profile, draft });
      }
      setValues(state => {
        if (!state || state.owner !== owner || state.profile !== profile || state.revision !== revision) return state;
        // What was saved becomes what was read (an unset literal is gone). Editing is locked while pending; an edit
        // made anyway keeps its own changes, and the names it added stay unless the write made them read literals.
        const { next, current } = settleValues(state, draft, sent);
        const added = current ? [] : next.added.filter(name => next.read === null || !has(next.read, name));
        // A guarded write was applied at the revision read, so its receipt is the revision of what is now shown.
        return { ...next, added, revision: revision === null ? null : receipt };
      });
    } catch (cause) {
      // Nothing here reads the state again on its own: the values are read again only when the user asks.
      setError(revisionConflict(cause) ? t("accountConfiguration.valuesConflict") : cause instanceof Error ? cause.message : String(cause));
    } finally { setPending(null); }
  };

  if (!readable && !writable) return null;
  return (
    <div className="grid min-w-0 gap-3" data-account-profile-values={registrationId}>
      <p className="text-xs text-muted-foreground">{t("accountConfiguration.valuesOnlyHint")}</p>
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <div className="min-w-0 space-y-1.5 sm:w-64">
          <Label htmlFor={`${id}-profile`}>{t("accountConfiguration.valuesProfile")}</Label>
          <Input id={`${id}-profile`} value={profileName} placeholder={t("accountConfiguration.activeProfile")} autoComplete="off" spellCheck={false}
            maxLength={40} onChange={event => { drop(); setProfileName(event.target.value); }} />
        </div>
        {shown
          ? <Button type="button" variant="outline" onClick={drop} data-hide-values>
              <EyeOff aria-hidden className="size-4" />{t("environment.hideValues")}
            </Button>
          : <>
              {readable && (
                <Button type="button" variant="outline" onClick={() => void read()} disabled={pending !== null} aria-busy={pending === "read"} data-read-values>
                  {pending === "read" ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <Eye aria-hidden className="size-4" />}
                  {t("environment.showValues")}
                </Button>
              )}
              {(!readable || access.valuesRead === "unknown") && writable && (
                <Button type="button" variant="outline" onClick={writeBlind} disabled={pending !== null} data-write-values>
                  <PencilLine aria-hidden className="size-4" />{t("accountConfiguration.writeWithoutReading")}
                </Button>
              )}
            </>}
      </div>
      {!readable && <p className="text-xs text-muted-foreground">{t("environment.valuesReadDenied")}</p>}
      {phase === null
        ? <p className="text-xs text-muted-foreground" data-values-phase-unknown>{t("accountConfiguration.valuesStopUnknown")}</p>
        : serverActive(phase) && <p className="text-xs text-muted-foreground">{t("accountConfiguration.valuesStopHint")}</p>}
      {shown && (
        <form className="grid min-w-0 gap-3" onSubmit={event => void save(event)}>
          {shown.read === null && <p className="text-xs text-muted-foreground">{t("accountConfiguration.writeOnlyHint")}</p>}
          {shown.read !== null && names.length === 0 && <p className="text-sm text-muted-foreground">{t("accountConfiguration.noReadValues")}</p>}
          {names.map(name => {
            const known = shown.read !== null && has(shown.read, name);
            const edited = has(shown.edits, name);
            const unset = edited && shown.edits[name] === null;
            const value = edited ? shown.edits[name] ?? "" : known ? shown.read![name]! : "";
            return (
              <div key={name} className="grid min-w-0 gap-1.5" data-account-value={name}>
                <Label htmlFor={`${id}-value-${name}`} className="break-all font-mono text-xs">{name}</Label>
                <div className="flex min-w-0 items-center gap-2">
                  <Input id={`${id}-value-${name}`} value={unset ? "" : value} autoComplete="off" spellCheck={false} className="min-w-0 font-mono"
                    placeholder={t(unset ? "environment.valueUnsetPending" : known || edited ? "environment.emptyValue" : "environment.noValue")}
                    readOnly={!writable || unset || locked} aria-invalid={invalid.includes(name) || undefined}
                    onChange={event => edit(name, event.target.value)} />
                  {writable && (edited
                    ? <Button type="button" size="icon-sm" variant="ghost" onClick={() => undo(name)} disabled={locked}
                        aria-label={t("environment.undoValue", { variable: name })} title={t("environment.undoValue", { variable: name })}><Undo2 aria-hidden /></Button>
                    // Unset is offered for a literal the read showed, and for any name when nothing was read.
                    : (known || shown.read === null) && (
                      <Button type="button" size="icon-sm" variant="ghost" onClick={() => edit(name, null)} disabled={locked}
                        aria-label={t("environment.unsetValue", { variable: name })} title={t("environment.unsetValue", { variable: name })}><X aria-hidden /></Button>
                    ))}
                </div>
              </div>
            );
          })}
          {invalid.length > 0 && <p className="text-xs text-destructive" data-values-invalid>{t("environment.valueInvalid", { names: invalid.join(", ") })}</p>}
          {writable && (
            <div className="flex min-w-0 flex-wrap items-end gap-2">
              <div className="min-w-0 space-y-1.5 sm:w-64">
                <Label htmlFor={`${id}-add`}>{t("accountConfiguration.addVariable")}</Label>
                <Input id={`${id}-add`} value={newName} autoComplete="off" spellCheck={false} className="font-mono" maxLength={128}
                  readOnly={locked} onChange={event => setNewName(event.target.value)}
                  onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />
              </div>
              <Button type="button" variant="outline" onClick={add} disabled={locked || newName.trim() === "" || names.includes(newName.trim())}>
                <Plus aria-hidden className="size-4" />{t("accountConfiguration.addVariableAction")}
              </Button>
            </div>
          )}
          {!writable && <p className="text-xs text-muted-foreground">{t("environment.valuesWriteDenied")}</p>}
          {writable && (
            <Button type="submit" className="w-fit" disabled={pending !== null || Object.keys(patch).length === 0 || invalid.length > 0}
              aria-busy={pending === "write"} data-save-values>
              {pending === "write" && <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />}
              {t("environment.saveValues")}
            </Button>
          )}
        </form>
      )}
      {error && <Alert variant="destructive" data-values-error><AlertTriangle aria-hidden /><AlertDescription>{error}</AlertDescription></Alert>}
    </div>
  );
}

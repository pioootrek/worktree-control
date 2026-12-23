"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  invalidLiterals, nextValuesDraft, offered, ownIncrement, parseVariableNames, sameNames, serverActive, settleValues, valuesPatch,
  type ConfigurationAccess, type RegistrationConfiguration, type ValuesDraft,
} from "@/features/configuration/configuration-model";
import { revisionConflict, type ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { useI18n } from "@/i18n/provider";
import type { RuntimePhase } from "@/shared/contracts";
import { AlertTriangle, Eye, EyeOff, LoaderCircle, RefreshCw, Undo2, Variable, X } from "lucide-react";
import { FormEvent, useRef, useState } from "react";

type Profile = RegistrationConfiguration["environmentProfiles"][number];

/**
 * Literal values of one saved profile, read on request; dropped when the dialog closes or the profile changes.
 * `draft` is the identity of the edit (`nextValuesDraft`), which keys the write instead of the literals.
 */
interface Values { profile: string; read: Record<string, string>; edits: ValuesDraft; draft: string }

/**
 * The development environment profiles of one registration (D3-6). Structure and literal values are separate
 * operations, offered by separate hints:
 * - names (`profile.structure_save`, `config:write`) are edited as text, one per line, and keep existing values;
 *   a save carries the revision the dialog shows, so names added elsewhere since are never dropped unseen;
 * - values (`profile.values_read` with `secrets:read`, `profile.values_set` with `secrets:write`) are read only when
 *   the user asks, for a saved profile's saved names, and are never kept after the dialog closes. An empty field is
 *   the empty string; unsetting a literal is its own explicit control. Only changed names are sent;
 * - activation (`profile.select`, `profiles:select`) carries the revision of the configuration the dialog shows too:
 *   a change made elsewhere since is refused (`revision_conflict`) rather than overridden unseen, and the refusal
 *   counts as a newer revision seen, so it asks for a reload even before any structure shows one. A write of the
 *   dialog advances that revision only when its receipt is the write's own increment (`ownIncrement`); a receipt
 *   past it keeps the revision shown and asks for a reload. Activation, a names save and a deletion wait for it; a
 *   deletion carries no revision, so decided on a past structure it would undo a change made since, unseen;
 * - deletion (`profile.delete`, `config:write`) is offered for neither the default nor the active profile.
 * Nothing restarts the server. A change to the active profile and an activation need a stopped server, which the
 * dialog says before the controller refuses it (`runtime_active`). The draft starts from the shown `config.read`
 * whenever the dialog opens. A reload reads `config.read` again and starts over only from an answer no older than the
 * newest revision seen; a failed or older answer keeps the warning, and an answer after the dialog closed or started
 * again is dropped. A refusal is shown inside the dialog, which stays open. While a request is pending the values
 * cannot be edited, so a confirmed values write never overwrites an edit made after it was sent.
 */
export function EnvironmentSettingsDialog({
  name,
  registrationId,
  mappingVersion,
  configuration,
  phase,
  session,
  access,
}: {
  name: string;
  registrationId: string;
  mappingVersion: number | null;
  configuration: RegistrationConfiguration | null;
  phase: RuntimePhase;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>(configuration?.environmentProfiles ?? []);
  const [selected, setSelected] = useState(configuration?.selectedEnvironmentProfile ?? "default");
  /** The revision of the configuration the dialog shows: every decision is made on it. */
  const [revision, setRevision] = useState(configuration?.revision ?? 0);
  /**
   * The newest revision seen (a structure, a values read, a write's receipt), kept while the dialog is closed: newer
   * than `revision` means the dialog shows a past state. It never goes back, so neither an older cached structure on
   * opening nor an older reload answer hides a change already seen. `observed` holds it for answers on their way.
   */
  const [seen, setSeen] = useState(configuration?.revision ?? 0);
  const observed = useRef(configuration?.revision ?? 0);
  const [profileName, setProfileName] = useState(selected);
  const [text, setText] = useState("");
  const [values, setValues] = useState<Values | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /**
   * Advanced whenever shown values must go: the dialog closes, the profile changes, the values are hidden. A values
   * read that answers after it shows nothing, and its request is aborted.
   */
  const epoch = useRef(0);
  const valuesRead = useRef<AbortController | null>(null);
  /** Advanced whenever the draft starts again from `config.read`: a write that answers after it changes nothing shown. */
  const generation = useRef(0);
  /** The reload's `config.read` on its way; aborted when the dialog closes or its draft starts again. */
  const reloadRead = useRef<AbortController | null>(null);
  const active = serverActive(phase);
  const mapping = mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion };
  const saved = profiles.find(profile => profile.name === profileName) ?? null;
  const names = parseVariableNames(text);
  const namesChanged = saved === null || !sameNames(saved.variableNames, names);
  // The active profile's structure and values, and any activation, need a stopped server.
  const stopRequired = active && profileName === selected;
  const structureWritable = offered(access.write);
  const valuesReadable = offered(access.valuesRead);
  const valuesWritable = offered(access.valuesWrite);
  const selectable = offered(access.select);
  // Values are shown only while the hint allows reading them; a lost permission hides what was read.
  const shownValues = valuesReadable && values !== null && values.profile === profileName ? values : null;
  const patch = shownValues && saved ? valuesPatch(shownValues.read, shownValues.edits, saved.variableNames) : {};
  const invalid = invalidLiterals(patch);
  const changedElsewhere = Math.max(seen, configuration?.revision ?? 0) > revision;
  // Values are not edited while any request is pending: its answer may settle or reshape them.
  const locked = pending !== null;
  const id = (part: string) => `environment-${part}-${registrationId}`;

  const dropValues = () => {
    epoch.current += 1;
    valuesRead.current?.abort();
    valuesRead.current = null;
    setValues(null);
  };

  const cancelReload = () => {
    reloadRead.current?.abort();
    reloadRead.current = null;
  };

  /** Records a revision seen; the newest one decides whether the dialog shows a past state. */
  const observe = (next: number) => {
    observed.current = Math.max(observed.current, next);
    setSeen(observed.current);
  };

  const reset = (from: RegistrationConfiguration) => {
    generation.current += 1;
    cancelReload();
    dropValues();
    setProfiles(from.environmentProfiles);
    setSelected(from.selectedEnvironmentProfile);
    setRevision(from.revision);
    observe(from.revision);
    setProfileName(from.selectedEnvironmentProfile);
    setText((from.environmentProfiles.find(profile => profile.name === from.selectedEnvironmentProfile)?.variableNames ?? []).join("\n"));
    setFailure(null);
  };

  const run = async (kind: string, work: (session: ConfigurationSession) => Promise<void>) => {
    if (!session) return setFailure(t("dashboard.sessionPending"));
    setPending(kind);
    setFailure(null);
    try { await work(session); } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    } finally { setPending(null); }
  };

  /**
   * Records a confirmed write made on the revision `base` shown in the generation `started`, and tells whether the
   * write may be applied to what the dialog shows. A reset since means the draft came from a newer read, which the
   * write must not touch. The revision shown advances only to the write's own increment; any other receipt reveals a
   * change made elsewhere, so the revision stays and the dialog asks for a reload (`changedElsewhere`).
   */
  const confirmed = (base: number, started: number, receipt: number): boolean => {
    observe(receipt);
    if (started !== generation.current) return false;
    if (ownIncrement(base, receipt)) setRevision(receipt);
    return true;
  };

  /**
   * Sends a write that carries the revision `base`. Its refusal as `revision_conflict` proves a revision past `base`,
   * which is seen like any other: the reload is offered and every decision waits for it, also after the dialog is
   * opened again from an older cached structure, and a reload answer older than that is refused. Nothing is resent.
   */
  const guarded = async <T,>(base: number, send: () => Promise<T>): Promise<T> => {
    try { return await send(); } catch (cause) {
      if (revisionConflict(cause)) observe(base + 1);
      throw cause;
    }
  };

  const saveNames = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // A change seen elsewhere is reviewed first: the revision shown would be refused anyway.
    if (changedElsewhere) return;
    const profile = profileName;
    const base = revision;
    const started = generation.current;
    void run("names", async current => {
      // The revision this dialog shows, also when no change elsewhere was seen: names saved on a past structure would
      // drop names added since, so the controller refuses them (`revision_conflict`) instead.
      const receipt = await guarded(base, () => current.write("profile.structure_save",
        { registrationId, ...mapping, name: profile, variableNames: names, expectedRevision: base }, t("environment.saved", { name })));
      if (!confirmed(base, started, receipt.revision)) return;
      setProfiles(list => [...list.filter(item => item.name !== profile), { name: profile, variableNames: names }].sort((a, b) => a.name.localeCompare(b.name)));
      // Kept names keep their values; a removed name's value is gone and a new one has none yet.
      setValues(state => state && state.profile === profile ? {
        profile,
        read: Object.fromEntries(Object.entries(state.read).filter(([key]) => names.includes(key))),
        edits: Object.fromEntries(Object.entries(state.edits).filter(([key]) => names.includes(key))),
        draft: nextValuesDraft(),
      } : state);
    });
  };

  const loadValues = () => {
    const profile = profileName;
    const asked = epoch.current;
    const controller = new AbortController();
    valuesRead.current?.abort();
    valuesRead.current = controller;
    void run("load", async current => {
      try {
        const answer = await current.read("profile.values_read", { registrationId, name: profile }, controller.signal);
        // Closed, hidden or another profile meanwhile: the literals are dropped unseen.
        if (asked !== epoch.current || controller.signal.aborted) return;
        observe(answer.revision);
        setValues({ profile, read: answer.values, edits: {}, draft: nextValuesDraft() });
      } catch (cause) {
        if (asked !== epoch.current || controller.signal.aborted) return;
        throw cause;
      } finally {
        if (valuesRead.current === controller) valuesRead.current = null;
      }
    });
  };

  /**
   * Starts the draft again from a fresh `config.read`, never from the cached structure, which may be older than a
   * revision already seen (a values read or a receipt reveals one without any registry event). A failed answer, or
   * one older than the newest revision seen, keeps the warning and every decision it blocks. Closing the dialog or
   * starting its draft again drops the answer.
   */
  const reload = () => {
    const started = generation.current;
    const known = configuration?.revision ?? 0;
    const controller = new AbortController();
    cancelReload();
    reloadRead.current = controller;
    void run("reload", async current => {
      try {
        const answer = await current.read("config.read", { registrationId }, controller.signal);
        if (started !== generation.current || controller.signal.aborted) return;
        if (answer.revision < Math.max(observed.current, known)) throw new Error(t("configuration.stale"));
        reset(answer);
      } catch (cause) {
        if (started !== generation.current || controller.signal.aborted) return;
        throw cause;
      } finally {
        if (reloadRead.current === controller) reloadRead.current = null;
      }
    });
  };

  const edit = (variable: string, value: string | null) => {
    if (locked) return;
    setValues(state => state && { ...state, edits: { ...state.edits, [variable]: value }, draft: nextValuesDraft() });
  };
  const undo = (variable: string) => {
    if (locked) return;
    setValues(state => {
      if (!state) return state;
      const edits = { ...state.edits };
      delete edits[variable];
      return { ...state, edits, draft: nextValuesDraft() };
    });
  };

  const saveValues = () => {
    if (!shownValues || Object.keys(patch).length === 0 || invalid.length > 0) return;
    const profile = profileName;
    const sent = patch;
    const draft = shownValues.draft;
    const base = revision;
    const started = generation.current;
    void run("values", async current => {
      const receipt = await current.write("profile.values_set", { registrationId, ...mapping, name: profile, values: sent },
        t("environment.valuesSaved", { name, profile }), { registrationId, name: profile, draft });
      if (!confirmed(base, started, receipt.revision)) return;
      // Editing is locked while pending; an edit made anyway keeps its own changes (`settleValues`).
      setValues(state => (!state || state.profile !== profile ? state : settleValues(state, draft, sent).next));
    });
  };

  const activate = () => {
    // A change seen elsewhere is reviewed first: the revision shown would be refused anyway.
    if (changedElsewhere) return;
    const profile = profileName;
    const base = revision;
    const started = generation.current;
    void run("activate", async current => {
      // The revision of the configuration this dialog shows: a change made elsewhere since is refused, never overridden.
      const receipt = await guarded(base, () => current.write("profile.select",
        { registrationId, ...mapping, name: profile, expectedRevision: base }, t("environment.selected", { profile })));
      if (!confirmed(base, started, receipt.revision)) return;
      setSelected(profile);
    });
  };

  const remove = () => {
    // A deletion carries no revision: it is decided on the current structure only.
    if (changedElsewhere) return;
    const profile = profileName;
    if (!window.confirm(t("environment.deleteConfirm", { profile }))) return;
    const base = revision;
    const started = generation.current;
    void run("delete", async current => {
      const receipt = await current.write("profile.delete", { registrationId, ...mapping, name: profile }, t("environment.deleted", { profile }));
      if (!confirmed(base, started, receipt.revision)) return;
      setProfiles(list => list.filter(item => item.name !== profile));
      dropValues();
      setProfileName(selected);
      setText((profiles.find(item => item.name === selected)?.variableNames ?? []).join("\n"));
    });
  };

  const chooseProfile = (next: string) => {
    const profile = profiles.find(candidate => candidate.name === next);
    if (!profile) return;
    dropValues();
    setProfileName(profile.name);
    setText(profile.variableNames.join("\n"));
  };

  const close = (next: boolean) => {
    if (next && configuration) reset(configuration);
    // Literal values never outlive the dialog, nor does a read still on its way.
    if (!next) { dropValues(); cancelReload(); setFailure(null); }
    setOpen(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogTrigger asChild>
        <Button variant="outline" size="icon-sm" aria-label={t("environment.settings")} title={t("environment.settings")} disabled={!configuration || !session}>
          <Variable aria-hidden />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t("environment.title")}</DialogTitle>
          <DialogDescription>{t("environment.description", { name })}</DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={saveNames}>
          {changedElsewhere && (
            <Alert variant="warning" data-configuration-changed>
              <AlertTriangle aria-hidden />
              <AlertDescription className="flex flex-wrap items-center gap-2">
                {t("environment.changedElsewhere")}
                <Button type="button" size="sm" variant="outline" onClick={reload} disabled={pending !== null}>
                  {pending === "reload" ? <LoaderCircle className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}{t("environment.reload")}
                </Button>
              </AlertDescription>
            </Alert>
          )}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor={id("profile-list")}>{t("environment.profile")}</Label>
              <Select value={saved ? profileName : ""} onValueChange={chooseProfile}>
                <SelectTrigger id={id("profile-list")} className="w-full"><SelectValue placeholder={t("environment.newProfile")} /></SelectTrigger>
                <SelectContent>{profiles.map((profile) => <SelectItem key={profile.name} value={profile.name}>{profile.name}{profile.name === selected ? ` · ${t("environment.active")}` : ""}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor={id("profile-name")}>{t("environment.profileName")}</Label>
              <Input id={id("profile-name")} value={profileName} onChange={(event) => { dropValues(); setProfileName(event.target.value); }} maxLength={40} required readOnly={!structureWritable} />
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor={id("names")}>{t("environment.variables")}</Label>
            <textarea
              id={id("names")}
              className="min-h-40 w-full resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-sm outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/50"
              value={text}
              onChange={(event) => setText(event.target.value)}
              placeholder={"PLAYWRIGHT_E2E\nQA_SHOTS_FROZEN_CLOCK_ISO"}
              spellCheck={false}
              readOnly={!structureWritable}
              aria-describedby={id("names-hint")}
            />
            <p id={id("names-hint")} className="text-xs text-muted-foreground">{t("environment.hint")}</p>
            {!structureWritable && <p className="text-sm text-muted-foreground" data-configuration-denied="structure">{t("environment.structureDenied")}</p>}
          </div>

          <section className="space-y-2 rounded-md border border-border p-3" aria-labelledby={id("values-title")} data-environment-values>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id={id("values-title")} className="text-sm font-medium">{t("environment.values")}</h3>
              {valuesReadable && saved && (shownValues
                ? <Button type="button" size="sm" variant="ghost" onClick={dropValues}><EyeOff aria-hidden />{t("environment.hideValues")}</Button>
                : <Button type="button" size="sm" variant="outline" onClick={loadValues} disabled={pending !== null}>
                    {pending === "load" ? <LoaderCircle className="animate-spin" aria-hidden /> : <Eye aria-hidden />}{t("environment.showValues")}
                  </Button>)}
            </div>
            <p className="text-xs text-muted-foreground">{t("environment.valuesHint")}</p>
            {!valuesReadable && <p className="text-sm text-muted-foreground" data-configuration-denied="values-read">{t("environment.valuesReadDenied")}</p>}
            {valuesReadable && !saved && <p className="text-sm text-muted-foreground">{t("environment.valuesUnsaved")}</p>}
            {shownValues && saved && (saved.variableNames.length === 0
              ? <p className="text-sm text-muted-foreground">{t("environment.noValues")}</p>
              : <div className="grid gap-2">
                  {saved.variableNames.map(variable => {
                    const hasValue = Object.prototype.hasOwnProperty.call(shownValues.read, variable);
                    const edited = Object.prototype.hasOwnProperty.call(shownValues.edits, variable);
                    const unset = edited && shownValues.edits[variable] === null;
                    const value = edited ? shownValues.edits[variable] ?? "" : shownValues.read[variable] ?? "";
                    return (
                      <div key={variable} className="grid gap-1 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-center" data-environment-value={variable}>
                        <Label htmlFor={id(`value-${variable}`)} className="break-all font-mono text-xs">{variable}</Label>
                        <Input id={id(`value-${variable}`)} className="font-mono" autoComplete="off" spellCheck={false}
                          value={unset ? "" : value} placeholder={t(unset ? "environment.valueUnsetPending" : hasValue || edited ? "environment.emptyValue" : "environment.noValue")}
                          readOnly={!valuesWritable || unset || locked} aria-invalid={invalid.includes(variable) || undefined}
                          onChange={event => edit(variable, event.target.value)} />
                        {valuesWritable && (unset || edited
                          ? <Button type="button" size="icon-sm" variant="ghost" onClick={() => undo(variable)} disabled={locked}
                              aria-label={t("environment.undoValue", { variable })} title={t("environment.undoValue", { variable })}><Undo2 aria-hidden /></Button>
                          : hasValue
                            ? <Button type="button" size="icon-sm" variant="ghost" onClick={() => edit(variable, null)} disabled={locked}
                                aria-label={t("environment.unsetValue", { variable })} title={t("environment.unsetValue", { variable })}><X aria-hidden /></Button>
                            : <span aria-hidden className="hidden sm:block sm:w-8" />)}
                      </div>
                    );
                  })}
                </div>)}
            {invalid.length > 0 && <p className="text-xs text-destructive" data-values-invalid>{t("environment.valueInvalid", { names: invalid.join(", ") })}</p>}
            {shownValues && namesChanged && <p className="text-xs text-warning-foreground">{t("environment.valuesUnsaved")}</p>}
            {shownValues && !valuesWritable && <p className="text-sm text-muted-foreground" data-configuration-denied="values-write">{t("environment.valuesWriteDenied")}</p>}
            {shownValues && valuesWritable && (
              <div className="flex justify-end">
                <Button type="button" variant="secondary" onClick={saveValues} disabled={pending !== null || stopRequired || Object.keys(patch).length === 0 || invalid.length > 0}>
                  {pending === "values" && <LoaderCircle className="animate-spin" aria-hidden />}{t("environment.saveValues")}
                </Button>
              </div>
            )}
          </section>

          {stopRequired && <p className="text-sm text-warning-foreground">{t("environment.restartHint")}</p>}
          {active && saved && profileName !== selected && selectable && <p className="text-sm text-warning-foreground">{t("environment.stopBeforeActivate")}</p>}
          {saved && profileName !== selected && !selectable && <p className="text-sm text-muted-foreground" data-configuration-denied="select">{t("environment.selectDenied")}</p>}
          {failure && (
            <Alert variant="destructive" data-dialog-failure>
              <AlertTriangle aria-hidden /><AlertDescription>{failure}</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            {structureWritable && saved && profileName !== "default" && profileName !== selected && (
              <Button type="button" variant="destructive" onClick={remove} disabled={pending !== null || changedElsewhere}>{t("environment.delete")}</Button>
            )}
            {selectable && saved && profileName !== selected && (
              <Button type="button" variant="secondary" onClick={activate} disabled={pending !== null || active || changedElsewhere}>{t("environment.activate")}</Button>
            )}
            <Button type="button" variant="ghost" onClick={() => close(false)}>{t("common.close")}</Button>
            {structureWritable && (
              <Button type="submit" disabled={pending !== null || stopRequired || !namesChanged || changedElsewhere}>{pending === "names" && <LoaderCircle className="animate-spin" aria-hidden />}{t("environment.saveNames")}</Button>
            )}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

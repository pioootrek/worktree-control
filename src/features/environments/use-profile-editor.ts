"use client";

import { useEffect, useRef, useState } from "react";

import {
  draftPatch, invalidLiterals, invalidNames, nextValuesDraft, offered, ownIncrement, parseEnvironmentBlock, parseVariableNames, sameNames, serverActive, settleValues,
  type ConfigurationAccess, type RegistrationConfiguration, type ValuesDraft,
} from "@/features/configuration/configuration-model";
import { revisionConflict, type ConfigurationSession } from "@/features/configuration/use-configuration-session";
import { registrationTarget } from "@/features/system/system-model";
import { useI18n } from "@/i18n/provider";
import type { RuntimePhase } from "@/shared/contracts";

type Profiles = RegistrationConfiguration["environmentProfiles"];

/**
 * Literal values of one profile. `read` is null while they were not read; `edits` are the user's changes; `draft` is
 * the identity of the edit (`nextValuesDraft`), which keys the write instead of the literals.
 */
interface Values { profile: string; read: Record<string, string> | null; edits: ValuesDraft; draft: string }

/** Changes set aside by a reload, for the user to put back or drop. */
interface KeptDraft { profile: string; names: string[]; edits: ValuesDraft }

/** What the last paste did; it names variables and lines, never a literal. */
export interface PasteResult { added: number; set: number; skipped: { line: number; name: string | null }[]; withoutValues: boolean }

export interface ProfileEditorOptions {
  name: string;
  registrationId: string;
  mappingVersion: number | null;
  configuration: RegistrationConfiguration;
  phase: RuntimePhase;
  session: ConfigurationSession | null;
  access: ConfigurationAccess;
  /**
   * The newest configuration revision seen (a structure, a values read, a write's receipt), held by the owner so that
   * it outlives this editor: neither an older cached structure nor an older reload answer hides a change already seen.
   */
  seen: number;
  onSeen: (revision: number) => void;
}

/** The contract's limit of variables in one profile (`configuration-fields.ts`). */
export const MAX_VARIABLES = 100;

const namesOf = (profiles: Profiles, name: string): string[] => profiles.find(profile => profile.name === name)?.variableNames ?? [];

/**
 * The draft of one registration's development environment profiles (D3-6) and the rules of its requests. Structure and
 * literal values are separate operations, offered by separate hints:
 * - names (`profile.structure_save`, `config:write`) keep existing values; a save carries the revision shown, so names
 *   added elsewhere since are never dropped unseen;
 * - values (`profile.values_read` with `secrets:read`, `profile.values_set` with `secrets:write`) are read only when
 *   the user asks and leave with this editor. An empty field is the empty string; unsetting a literal is explicit.
 *   Only changed names are sent; without a read, only what the user typed;
 * - activation (`profile.select`, `profiles:select`) carries the revision shown too, and a refusal of either as
 *   `revision_conflict` counts as a newer revision seen, even before any structure shows one. A write advances the
 *   revision only when its receipt is the write's own increment (`ownIncrement`);
 * - deletion (`profile.delete`, `config:write`) is offered for neither the default nor the active profile, and carries
 *   no revision. While a newer revision is known, names, activation and deletion wait for a reload.
 *
 * One save sends the names first, then the values, so a new variable gets its literal in one step; when the second
 * write fails, the names are saved and the values stay in the draft. Nothing restarts the server. A change to the
 * active profile and an activation need a stopped one.
 *
 * A structure that arrives without the user's asking replaces the one shown only when nothing is decided on it: the
 * draft has no change, or the profiles are the same. A reload sets the user's changes aside instead of dropping them.
 * Unmounting drops the draft and every literal, and aborts the reads on their way. Values cannot be edited while a
 * request is pending.
 */
export function useProfileEditor({ name, registrationId, mappingVersion, configuration, phase, session, access, seen, onSeen }: ProfileEditorOptions) {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<Profiles>(configuration.environmentProfiles);
  const [active, setActive] = useState(configuration.selectedEnvironmentProfile);
  /** The revision of the configuration shown: every decision is made on it. */
  const [revision, setRevision] = useState(configuration.revision);
  const [profileName, setProfileName] = useState(configuration.selectedEnvironmentProfile);
  /** The user asked for a new profile, so its name must be free. */
  const [creating, setCreating] = useState(false);
  const [text, setText] = useState(() => namesOf(configuration.environmentProfiles, configuration.selectedEnvironmentProfile).join("\n"));
  const [values, setValues] = useState<Values | null>(null);
  const [kept, setKept] = useState<KeptDraft | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  /** Counts the reloads and deletions, which take away the control the user operated. */
  const [focusLost, setFocusLost] = useState(0);
  /** The newest revision seen, for answers on their way. */
  const observed = useRef(Math.max(seen, configuration.revision));
  const valuesRead = useRef<AbortController | null>(null);
  const reloadRead = useRef<AbortController | null>(null);
  useEffect(() => () => { valuesRead.current?.abort(); reloadRead.current?.abort(); }, []);

  const target = registrationTarget(registrationId, mappingVersion);
  const saved = profiles.find(profile => profile.name === profileName) ?? null;
  const savedNames = saved?.variableNames ?? [];
  const names = parseVariableNames(text);
  const namesChanged = saved === null || !sameNames(savedNames, names);
  const structureWritable = offered(access.write);
  const valuesReadable = offered(access.valuesRead);
  const valuesWritable = offered(access.valuesWrite);
  const selectable = offered(access.select);
  // Literals show only while the hint allows reading them; a lost permission hides what was read.
  const read = valuesReadable ? values?.read ?? null : null;
  const edits: ValuesDraft = valuesWritable ? values?.edits ?? {} : {};
  const variables = { saved: savedNames, names, read };
  const patch = draftPatch(variables, edits);
  const valuesChanged = Object.keys(patch).length > 0;
  const changed = namesChanged || valuesChanged;
  const badNames = namesChanged ? invalidNames(names) : [];
  const tooMany = namesChanged && names.length > MAX_VARIABLES;
  const badValues = invalidLiterals(patch);
  const nameTaken = creating && saved !== null;
  const serverLive = serverActive(phase);
  // The active profile's structure and values need a stopped server.
  const stopRequired = serverLive && profileName === active;
  const newest = Math.max(seen, configuration.revision);
  const changedElsewhere = newest > revision;
  const locked = pending !== null;
  const savable = !locked && !stopRequired && changed && !nameTaken && badNames.length === 0 && !tooMany && badValues.length === 0
    && (!namesChanged || (structureWritable && !changedElsewhere));

  if (changedElsewhere && configuration.revision === newest && !locked && failure === null) {
    const fresh = configuration.environmentProfiles;
    const unchanged = active === configuration.selectedEnvironmentProfile && profiles.length === fresh.length
      && profiles.every(profile => fresh.some(other => other.name === profile.name && sameNames(other.variableNames, profile.variableNames)));
    if (unchanged || (!changed && kept === null)) {
      setProfiles(fresh);
      setActive(configuration.selectedEnvironmentProfile);
      setRevision(configuration.revision);
      if (!unchanged) {
        const next = fresh.some(profile => profile.name === profileName) ? profileName : configuration.selectedEnvironmentProfile;
        setProfileName(next);
        setText(namesOf(fresh, next).join("\n"));
      }
      // The literals read may be older than this revision; what the user typed stays.
      setValues(state => (state && unchanged && Object.keys(state.edits).length > 0 ? { ...state, read: null, draft: nextValuesDraft() } : null));
    }
  }

  const observe = (next: number) => {
    observed.current = Math.max(observed.current, next);
    onSeen(observed.current);
  };

  const abortValues = () => {
    valuesRead.current?.abort();
    valuesRead.current = null;
  };

  /** Takes the literals read off the page; the user's own changes stay, under the profile `profile`. */
  const hideValues = (profile = profileName) => {
    abortValues();
    setValues(state => (state && Object.keys(state.edits).length > 0 ? { profile, read: null, edits: state.edits, draft: nextValuesDraft() } : null));
  };

  const show = (profile: string, list: readonly string[], changes: ValuesDraft = {}) => {
    abortValues();
    setCreating(false);
    setProfileName(profile);
    setText(list.join("\n"));
    setValues(Object.keys(changes).length > 0 ? { profile, read: null, edits: changes, draft: nextValuesDraft() } : null);
  };

  const run = async (kind: string, work: (session: ConfigurationSession) => Promise<void>) => {
    if (!session) return setFailure(t("dashboard.sessionPending"));
    setPending(kind);
    setFailure(null);
    try { await work(session); } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : String(cause));
    } finally { setPending(null); }
  };

  /** Records a confirmed write made on `base` and gives the revision its result may be shown at. */
  const confirmed = (base: number, receipt: number): number => {
    observe(receipt);
    const next = ownIncrement(base, receipt) ? receipt : base;
    setRevision(next);
    return next;
  };

  /** Sends a write that carries `base`. Its refusal as `revision_conflict` proves a newer revision; nothing is resent. */
  const guarded = async <T,>(base: number, send: () => Promise<T>): Promise<T> => {
    try { return await send(); } catch (cause) {
      if (revisionConflict(cause)) observe(base + 1);
      throw cause;
    }
  };

  const save = () => {
    if (!savable) return;
    const profile = profileName;
    const sent = patch;
    void run("save", async current => {
      let base = revision;
      let draft = values?.draft ?? nextValuesDraft();
      if (namesChanged) {
        const receipt = await guarded(base, () => current.write("profile.structure_save",
          { ...target, name: profile, variableNames: names, expectedRevision: base }, t("environment.saved", { name })));
        base = confirmed(base, receipt.revision);
        draft = nextValuesDraft();
        const identity = draft;
        const retained = <V,>(record: Readonly<Record<string, V>>) => Object.fromEntries(Object.entries(record).filter(([key]) => names.includes(key)));
        setCreating(false);
        setProfiles(list => [...list.filter(item => item.name !== profile), { name: profile, variableNames: names }].sort((a, b) => a.name.localeCompare(b.name)));
        // Kept names keep their values; a removed name's value is gone and a new one has none yet.
        setValues(state => state && { ...state, read: state.read && retained(state.read), edits: retained(state.edits), draft: identity });
      }
      if (Object.keys(sent).length === 0) return;
      // The draft's identity is the intent, so the key an unconfirmed attempt holds never keeps a literal.
      const receipt = await current.write("profile.values_set", { ...target, name: profile, values: sent },
        t("environment.valuesSaved", { name, profile }), { registrationId, name: profile, draft });
      confirmed(base, receipt.revision);
      setValues(state => {
        if (!state || state.profile !== profile) return state;
        const { next } = settleValues(state, draft, sent);
        return next.read === null && Object.keys(next.edits).length === 0 ? null : next;
      });
    });
  };

  const loadValues = () => {
    const profile = profileName;
    const controller = new AbortController();
    abortValues();
    valuesRead.current = controller;
    void run("load", async current => {
      try {
        const answer = await current.read("profile.values_read", { registrationId, name: profile }, controller.signal);
        // Closed, hidden or another profile meanwhile: the literals are dropped unseen.
        if (controller.signal.aborted) return;
        observe(answer.revision);
        setValues(state => ({ profile, read: answer.values, edits: state?.edits ?? {}, draft: nextValuesDraft() }));
      } catch (cause) {
        if (!controller.signal.aborted) throw cause;
      } finally {
        if (valuesRead.current === controller) valuesRead.current = null;
      }
    });
  };

  /**
   * Starts again from a fresh `config.read`, never from the cached structure, which may be older than a revision
   * already seen. A failed answer, or one older than the newest revision seen, keeps the warning and what it blocks.
   */
  const reload = () => {
    const known = newest;
    const controller = new AbortController();
    reloadRead.current?.abort();
    reloadRead.current = controller;
    void run("reload", async current => {
      try {
        const answer = await current.read("config.read", { registrationId }, controller.signal);
        if (controller.signal.aborted) return;
        if (answer.revision < Math.max(observed.current, known)) throw new Error(t("configuration.stale"));
        if (changed) setKept({ profile: profileName, names, edits });
        setProfiles(answer.environmentProfiles);
        setActive(answer.selectedEnvironmentProfile);
        setRevision(answer.revision);
        observe(answer.revision);
        const next = answer.environmentProfiles.some(profile => profile.name === profileName) ? profileName : answer.selectedEnvironmentProfile;
        show(next, namesOf(answer.environmentProfiles, next));
        setFocusLost(count => count + 1);
      } catch (cause) {
        if (!controller.signal.aborted) throw cause;
      } finally {
        if (reloadRead.current === controller) reloadRead.current = null;
      }
    });
  };

  const activate = () => {
    // A change seen elsewhere is reviewed first: the revision shown would be refused anyway.
    if (changedElsewhere || locked) return;
    const profile = profileName;
    void run("activate", async current => {
      const receipt = await guarded(revision, () => current.write("profile.select",
        { ...target, name: profile, expectedRevision: revision }, t("environment.selected", { profile })));
      confirmed(revision, receipt.revision);
      setActive(profile);
    });
  };

  const remove = () => {
    // A deletion carries no revision: it is decided on the current structure only.
    if (changedElsewhere || locked) return;
    const profile = profileName;
    void run("delete", async current => {
      const receipt = await current.write("profile.delete", { ...target, name: profile }, t("environment.deleted", { profile }));
      confirmed(revision, receipt.revision);
      setProfiles(list => list.filter(item => item.name !== profile));
      show(active, namesOf(profiles, active));
      setFocusLost(count => count + 1);
    });
  };

  const edit = (variable: string, value: string | null) => {
    if (locked) return;
    setValues(state => ({ profile: profileName, read: state?.read ?? null, edits: { ...state?.edits, [variable]: value }, draft: nextValuesDraft() }));
  };
  const undo = (variable: string) => {
    if (locked) return;
    setValues(state => state && { ...state, edits: Object.fromEntries(Object.entries(state.edits).filter(([key]) => key !== variable)), draft: nextValuesDraft() });
  };

  /** Lists the saved names in their own order, so a variable removed and put back changes nothing. */
  const setNames = (next: readonly string[]) =>
    setText([...savedNames.filter(item => next.includes(item)), ...next.filter(item => !savedNames.includes(item))].join("\n"));

  /** Adds the variables of a typed name or a pasted `.env` text to the draft; a name already there gets the new value. */
  const add = (block: string): PasteResult & { names: string[] } => {
    const { entries, skipped } = parseEnvironmentBlock(block);
    const added = entries.filter(entry => !names.includes(entry.name)).map(entry => entry.name);
    const given = entries.filter((entry): entry is { name: string; value: string } => entry.value !== null);
    if (added.length > 0) setNames([...names, ...added]);
    if (valuesWritable && given.length > 0) {
      setValues(state => ({
        profile: profileName, read: state?.read ?? null, draft: nextValuesDraft(),
        edits: { ...state?.edits, ...Object.fromEntries(given.map(entry => [entry.name, entry.value])) },
      }));
    }
    return { names: added, added: added.length, set: valuesWritable ? given.length : 0, skipped, withoutValues: !valuesWritable && given.length > 0 };
  };

  return {
    profiles, active, profileName, text, names, saved, variables, edits, kept, pending, failure, focusLost,
    namesChanged, valuesChanged, changed, badNames, tooMany, badValues, serverLive, stopRequired, changedElsewhere, locked, savable, creating, nameTaken,
    structureWritable, valuesReadable, valuesWritable, selectable,
    /** The structure to compare the draft with, when a current one is already here. */
    theirs: changedElsewhere && configuration.revision === newest ? configuration.environmentProfiles : null,
    setText,
    rename: (next: string) => { hideValues(next); setProfileName(next); },
    choose: (next: string) => { if (profiles.some(profile => profile.name === next)) show(next, namesOf(profiles, next)); },
    /** Starts a new profile, empty or with this profile's names. */
    create: (withNames: boolean) => { show("", withNames ? names : []); setCreating(true); },
    discard: () => {
      const next = saved ? profileName : active;
      show(next, namesOf(profiles, next));
    },
    removeName: (variable: string) => { setText(names.filter(item => item !== variable).join("\n")); undo(variable); },
    restoreName: (variable: string) => setNames([...names, variable]),
    restoreKept: () => {
      if (!kept) return;
      show(kept.profile, kept.names, kept.edits);
      setCreating(!profiles.some(profile => profile.name === kept.profile));
      setKept(null);
    },
    dropKept: () => setKept(null),
    add, edit, undo, save, reload, activate, remove, loadValues, hideValues: () => hideValues(),
  };
}

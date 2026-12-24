"use client";

import { AlertTriangle, Copy, Eye, EyeOff, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { DiffView } from "@/components/diff-view";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { ViewSearch } from "@/features/commands";
import { variableChanges, variableRows } from "@/features/configuration/configuration-model";
import { Busy, ChangePreview, FailureNotice, FormActions } from "@/features/configuration/section-parts";
import { useI18n } from "@/i18n/provider";
import { MAX_VARIABLES, useProfileEditor, type PasteResult, type ProfileEditorOptions } from "./use-profile-editor";
import { VariableRows } from "./variable-rows";

/** From this many variables on, the list can be searched. */
const SEARCH_FROM = 9;

/**
 * The development environment profiles of one registration: which is active, its variables and, on request, their
 * masked literals (`useProfileEditor` holds the rules). The variables are edited as a list, which also takes a pasted
 * `.env` text, or as plain names, one per line. Before a save the section shows what changes, by name alone.
 */
export function ProfilesSection({ initialView = "list", nameAlwaysShown = false, ...options }: ProfileEditorOptions & {
  initialView?: "list" | "text";
  /** Shows the name of a saved profile in its own field too, where typing another name starts a new profile. */
  nameAlwaysShown?: boolean;
}) {
  const { t } = useI18n();
  const uid = useId();
  const id = (part: string) => `environment-${part}-${uid}`;
  const profileSelect = useRef<HTMLButtonElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const variableInput = useRef<HTMLInputElement>(null);
  const editor = useProfileEditor(options);
  const { active, profileName, saved, names, variables, edits, kept, pending, locked, changed, focusLost } = editor;
  // After the commit, when a confirmation over the section is gone too.
  useEffect(() => { if (focusLost > 0) profileSelect.current?.focus(); }, [focusLost]);
  const [view, setView] = useState(initialView);
  const [query, setQuery] = useState("");
  const [newVariable, setNewVariable] = useState("");
  const [pasted, setPasted] = useState<PasteResult | null>(null);
  const [focusName, setFocusName] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);

  const literalsShown = variables.read !== null;
  const editable = editor.structureWritable || editor.valuesWritable;
  const all = variableRows(variables, edits);
  const wanted = query.trim().toLowerCase();
  const searchable = all.length >= SEARCH_FROM;
  const rows = searchable && wanted ? all.filter(row => row.name.toLowerCase().includes(wanted)) : all;

  /** What belongs to the profile shown until now goes with it. */
  const leaveProfile = (move: () => void) => {
    move();
    setRevealed(null);
    setQuery("");
    setPasted(null);
    setNewVariable("");
    setFocusName(null);
  };
  const create = (withNames: boolean) => {
    leaveProfile(() => editor.create(withNames));
    // On the page the field appears with the new profile and takes the focus itself.
    nameInput.current?.focus();
  };

  const add = (block: string) => {
    if (block.trim() === "") return;
    const { names: added, ...result } = editor.add(block);
    const single = !/[\n=]/.test(block.trim());
    setPasted(single && added.length > 0 ? null : result);
    setQuery("");
    // A refused name stays in its field to be corrected; a paste never entered it.
    if (!single || result.skipped.length === 0) setNewVariable("");
    setFocusName(single && editor.valuesWritable ? added[0] ?? null : null);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    editor.save();
  };

  const saveKey = editor.namesChanged && editor.valuesChanged ? "environment.saveAll"
    : editor.valuesChanged || !editor.structureWritable ? "environment.saveValues" : "environment.saveNames";
  const deletable = editor.structureWritable && saved !== null && !editor.creating && profileName !== "default" && profileName !== active;
  const theirNames = editor.theirs?.find(profile => profile.name === profileName)?.variableNames;
  const keptNames = kept && editor.profiles.find(profile => profile.name === kept.profile)?.variableNames;

  const variableList = (
    <VariableRows id={id("row")} rows={view === "text" ? all.filter(row => saved?.variableNames.includes(row.name) && row.mark !== "removed") : rows}
      label={t(view === "text" ? "environment.values" : "environment.variables")} values={literalsShown || editor.valuesWritable} writable={editor.valuesWritable} locked={locked}
      invalid={editor.badValues} revealed={revealed} onReveal={setRevealed} onEdit={editor.edit} onUndo={editor.undo} focusName={focusName}
      {...(view === "list" && editor.structureWritable ? {
        onRemove: (name: string) => {
          editor.removeName(name);
          // An unsaved variable leaves the list with its button.
          if (!saved?.variableNames.includes(name)) variableInput.current?.focus();
        },
        onRestore: editor.restoreName,
      } : {})} />
  );

  return (
    <form className="grid min-w-0 gap-4" onSubmit={submit} data-profiles-section>
      {editor.changedElsewhere && (
        <div className="grid gap-2" data-configuration-changed>
          <Alert variant="warning">
            <AlertTriangle aria-hidden />
            <AlertDescription className="flex flex-wrap items-center gap-2">
              {t("environment.changedElsewhere")}
              <Button type="button" size="sm" variant="outline" onClick={editor.reload} disabled={locked}>
                {pending === "reload" ? <Busy /> : <RefreshCw aria-hidden />}{t("environment.reload")}
              </Button>
            </AlertDescription>
          </Alert>
          {editor.namesChanged && theirNames && <NamesDiff label={t("configuration.conflictLabel")} theirs={theirNames} mine={names} />}
        </div>
      )}
      {kept && (
        <div className="grid gap-2" data-kept-draft>
          <p role="status" className="text-sm">{t("environment.kept", { profile: kept.profile || t("environment.newProfile") })}</p>
          <NamesDiff label={t("configuration.conflictLabel")} theirs={keptNames ?? []} mine={kept.names} />
          {Object.keys(kept.edits).length > 0 && <p className="text-xs break-words text-muted-foreground">{t("environment.keptValues", { names: Object.keys(kept.edits).join(", ") })}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => { leaveProfile(editor.restoreKept); profileSelect.current?.focus(); }}>{t("environment.restoreKept")}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { editor.dropKept(); profileSelect.current?.focus(); }}>{t("environment.dropKept")}</Button>
          </div>
        </div>
      )}

      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <div className="grid min-w-0 grow basis-48 gap-2 sm:max-w-xs">
          <Label htmlFor={id("profile")}>{t("environment.profile")}</Label>
          <Select value={saved && !editor.creating ? profileName : ""} onValueChange={next => leaveProfile(() => editor.choose(next))}>
            <SelectTrigger ref={profileSelect} id={id("profile")} className="w-full min-w-0"><SelectValue placeholder={t("environment.newProfile")} /></SelectTrigger>
            <SelectContent>
              {editor.profiles.map(profile => <SelectItem key={profile.name} value={profile.name}>{profile.name}{profile.name === active ? ` · ${t("environment.active")}` : ""}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {editor.selectable && saved && !editor.creating && profileName !== active && (
          <Button type="button" variant="secondary" onClick={editor.activate} disabled={locked || editor.serverLive || editor.changedElsewhere}>
            {pending === "activate" && <Busy />}{t("environment.activate")}
          </Button>
        )}
        {editor.structureWritable && (
          <>
            <Button type="button" variant="outline" onClick={() => create(false)} disabled={locked}><Plus aria-hidden />{t("environment.newProfile")}</Button>
            {saved && !editor.creating && <Button type="button" variant="outline" onClick={() => create(true)} disabled={locked} title={t("environment.duplicateHint")}><Copy aria-hidden />{t("environment.duplicate")}</Button>}
          </>
        )}
        {deletable && (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button type="button" variant="destructive" disabled={locked || editor.changedElsewhere}><Trash2 aria-hidden />{t("environment.delete")}</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle className="break-words">{t("environment.deleteConfirm", { profile: profileName })}</AlertDialogTitle>
                <AlertDialogDescription>{t("environment.deleteDescription", { count: saved.variableNames.length })}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                <AlertDialogAction variant="destructive" onClick={() => leaveProfile(editor.remove)}>{t("environment.delete")}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
      {(nameAlwaysShown || editor.creating || !saved) && (
        <div className="grid gap-2 sm:max-w-xs">
          <Label htmlFor={id("name")}>{t("environment.profileName")}</Label>
          <Input ref={nameInput} id={id("name")} value={profileName} onChange={event => { setRevealed(null); editor.rename(event.target.value); }} maxLength={40} required
            autoComplete="off" spellCheck={false} className="font-mono" readOnly={!editor.structureWritable} autoFocus={!nameAlwaysShown}
            aria-invalid={editor.nameTaken || undefined} aria-describedby={editor.nameTaken ? id("name-taken") : undefined} />
          {editor.nameTaken && <p id={id("name-taken")} className="text-xs text-destructive">{t("environment.nameTaken")}</p>}
        </div>
      )}
      {editor.stopRequired && <p className="text-sm text-warning-foreground">{t("environment.restartHint")}</p>}
      {editor.serverLive && saved && profileName !== active && editor.selectable && <p className="text-sm text-warning-foreground">{t("environment.stopBeforeActivate")}</p>}
      {saved && profileName !== active && !editor.selectable && <p className="text-sm text-muted-foreground" data-configuration-denied="select">{t("environment.selectDenied")}</p>}

      <Tabs value={view} onValueChange={next => { setView(next as "list" | "text"); setFocusName(null); }} className="min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList aria-label={t("environment.view")}>
            <TabsTrigger value="list">{t("environment.view.list")}</TabsTrigger>
            <TabsTrigger value="text">{t("environment.view.text")}</TabsTrigger>
          </TabsList>
          {editor.valuesReadable && saved && saved.variableNames.length > 0 && (literalsShown
            ? <Button type="button" size="sm" variant="ghost" onClick={() => { editor.hideValues(); setRevealed(null); }}><EyeOff aria-hidden />{t("environment.hideValues")}</Button>
            : <Button type="button" size="sm" variant="outline" onClick={editor.loadValues} disabled={locked}>
                {pending === "load" ? <Busy /> : <Eye aria-hidden />}{t("environment.showValues")}
              </Button>)}
        </div>

        <TabsContent value="list" className="grid min-w-0 gap-3">
          {searchable && (
            <ViewSearch value={query} onChange={event => { setQuery(event.target.value); setFocusName(null); }} aria-label={t("environment.search")}
              placeholder={t("environment.search")} autoComplete="off" className="sm:max-w-xs"
              onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} />
          )}
          {all.length === 0
            ? <p className="rounded-lg border px-3 py-6 text-center text-sm text-muted-foreground">{t(editor.structureWritable ? "environment.noVariablesYet" : "environment.noValues")}</p>
            : rows.length === 0
              ? <p role="status" className="rounded-lg border px-3 py-6 text-center text-sm text-muted-foreground">{t("environment.noMatch", { query: query.trim() })}</p>
              : variableList}
          {editor.structureWritable && (
            <div className="grid gap-2">
              <Label htmlFor={id("new")}>{t("environment.newVariable")}</Label>
              <div className="flex min-w-0 gap-2 sm:max-w-md">
                <Input ref={variableInput} id={id("new")} value={newVariable} onChange={event => setNewVariable(event.target.value)} readOnly={locked}
                  className="font-mono" autoComplete="off" spellCheck={false} aria-describedby={id("new-hint")}
                  onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); if (!locked) add(newVariable); } }}
                  onPaste={event => {
                    // A `.env` text goes straight into the draft, so its literals never stand in a visible field.
                    const block = event.clipboardData.getData("text");
                    if (locked || !/[\n=]/.test(block.trim())) return;
                    event.preventDefault();
                    add(block);
                  }} />
                <Button type="button" variant="outline" onClick={() => add(newVariable)} disabled={locked || newVariable.trim() === ""}><Plus aria-hidden />{t("environment.addVariable")}</Button>
              </div>
              <p id={id("new-hint")} className="text-xs text-muted-foreground">{t("environment.pasteHint")}</p>
              <div role="status" className="text-xs">{pasted && <PasteSummary result={pasted} />}</div>
            </div>
          )}
        </TabsContent>

        <TabsContent value="text" className="grid min-w-0 gap-3">
          <div className="grid gap-2">
            <Label htmlFor={id("names")}>{t("environment.variables")}</Label>
            <Textarea id={id("names")} className="min-h-40 font-mono" value={editor.text} onChange={event => editor.setText(event.target.value)}
              placeholder={"PLAYWRIGHT_E2E\nQA_SHOTS_FROZEN_CLOCK_ISO"} spellCheck={false} readOnly={!editor.structureWritable} aria-describedby={id("names-hint")} />
            <p id={id("names-hint")} className="text-xs text-muted-foreground">{t("environment.hint")}</p>
          </div>
          {literalsShown && saved && saved.variableNames.length > 0 && variableList}
          {literalsShown && editor.namesChanged && <p className="text-xs text-muted-foreground">{t("environment.valuesUnsaved")}</p>}
        </TabsContent>
      </Tabs>

      {!editor.structureWritable && <p className="text-sm text-muted-foreground" data-configuration-denied="structure">{t("environment.structureDenied")}</p>}
      {!editor.valuesReadable && <p className="text-sm text-muted-foreground" data-configuration-denied="values-read">{t("environment.valuesReadDenied")}</p>}
      {literalsShown && !editor.valuesWritable && <p className="text-sm text-muted-foreground" data-configuration-denied="values-write">{t("environment.valuesWriteDenied")}</p>}
      {editor.badNames.length > 0 && <p className="text-xs break-words text-destructive" data-names-invalid>{t("environment.nameInvalid", { names: editor.badNames.join(", ") })}</p>}
      {editor.tooMany && <p className="text-xs text-destructive">{t("environment.tooMany", { max: MAX_VARIABLES })}</p>}
      {editor.badValues.length > 0 && <p className="text-xs break-words text-destructive" data-values-invalid>{t("environment.valueInvalid", { names: editor.badValues.join(", ") })}</p>}
      {editable && changed && all.some(row => row.mark !== null) && (
        <ChangePreview {...variableChanges(variables, edits, t("environment.noValue"))}
          note={editor.stopRequired ? null : t(profileName === active ? "configuration.nextStart" : "environment.appliesWhenActive")} />
      )}
      <FailureNotice message={editor.failure} />
      {editable && (
        <FormActions>
          {changed && <Button type="button" variant="ghost" onClick={() => { leaveProfile(editor.discard); profileSelect.current?.focus(); }} disabled={locked}>{t("configuration.discard")}</Button>}
          <Button type="submit" disabled={!editor.savable}>{pending === "save" && <Busy />}{t(saveKey)}</Button>
        </FormActions>
      )}
    </form>
  );
}

function NamesDiff({ label, theirs, mine }: { label: string; theirs: readonly string[]; mine: readonly string[] }) {
  const { t } = useI18n();
  return <DiffView label={label} beforeLabel={t("configuration.theirs")} afterLabel={t("configuration.yours")} before={theirs.join("\n")} after={mine.join("\n")} />;
}

function PasteSummary({ result }: { result: PasteResult }) {
  const { t } = useI18n();
  const skipped = result.skipped.map(entry => entry.name ?? t("environment.pastedLine", { line: entry.line })).join(", ");
  return (
    <>
      {result.added + result.set > 0
        ? <p>{t("environment.pasted", { added: result.added, set: result.set })}</p>
        : !skipped && !result.withoutValues && <p>{t("environment.alreadyListed")}</p>}
      {result.withoutValues && <p className="text-muted-foreground">{t("environment.pastedWithoutValues")}</p>}
      {skipped && <p className="break-words text-warning-foreground" data-paste-skipped>{t("environment.pastedSkipped", { items: skipped })}</p>}
    </>
  );
}

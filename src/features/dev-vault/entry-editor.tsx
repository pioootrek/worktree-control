"use client";

import { ArrowLeft, Eye, EyeOff, FileUp, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Busy, FailureNotice, FormActions } from "@/features/configuration/section-parts";
import { useLeave, useUnsavedChanges } from "@/features/navigation/unsaved-changes";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { DotenvSource, readDotenv, type UnreadDotenv } from "./dotenv-source";
import { DraftRows } from "./draft-rows";
import type { ReadEntry } from "./entry-detail";
import { SecretDiff } from "./secret-diff";
import { useConceal } from "./use-conceal";
import { nextAttempt, VaultFailure, type VaultSession } from "./use-vault-session";
import {
  differing, draftProblems, draftValues, ENTRY_NAME_LENGTH, FAULT_KEYS, LIMITS, maySave, mergeValues, NAME_PROBLEM_KEYS, overlaps, patchOf, rebaseDraft, renamed, startDraft, suggestedName,
  type VaultBase, type VaultDraft, type VaultValues,
} from "./vault-model";

/** The entry an edit started from; a new entry has none. */
export interface EditedEntry extends VaultBase { readonly entryId: string; readonly revision: number }

const NEW_ENTRY: VaultBase = { name: "", values: {} };
const NO_ROWS: ReadonlySet<number> = new Set();

/**
 * Edits an entry, or makes a new one from a .env or from typed variables. An edit is reviewed as a difference before it
 * is sent, and sends only what changed. When someone saved the entry meanwhile, the draft stays and can be put on top.
 */
export function EntryEditor({ session, registrationId, mappingVersion, entry, storedRevision, taken, withDotenv, readEntry, notify, onSaved, onOpen, onClose, onStale }: {
  session: VaultSession;
  registrationId: string;
  mappingVersion: number | null;
  entry: EditedEntry | null;
  /** The entry's revision as the list last gave it. */
  storedRevision: number | null;
  /** The names of all entries. */
  taken: readonly string[];
  /** Starts with a .env to take the variables from. */
  withDotenv: boolean;
  readEntry: ReadEntry;
  notify: (message: string) => void;
  onSaved: (entryId: string) => void;
  /** Goes to the stored entry of this name, without a question about the draft. */
  onOpen: (name: string) => void;
  onClose: () => void;
  /** The list may no longer be what the controller holds. */
  onStale: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [base, setBase] = useState<EditedEntry | null>(entry);
  const start = base ?? NEW_ENTRY;
  const [draft, setDraft] = useState<VaultDraft>(() => startDraft(entry ?? NEW_ENTRY));
  const [open, setOpen] = useState<ReadonlySet<number>>(NO_ROWS);
  const [unread, setUnread] = useState<UnreadDotenv | null>(null);
  const [source, setSource] = useState(withDotenv || entry === null);
  const [merged, setMerged] = useState<{ count: number; fileName: string | null; missing: readonly string[] } | null>(null);
  const [review, setReview] = useState(false);
  const [diffShown, setDiffShown] = useState(false);
  /** Set by the first attempt to go on: until then a missing name or an empty entry is not a mistake. */
  const [tried, setTried] = useState(false);
  const [theirs, setTheirs] = useState<EditedEntry | null>(null);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** The name of a new entry whose save got no answer. */
  const [unanswered, setUnanswered] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  /** What was last sent, so that the same draft sent again is the same attempt. */
  const sent = useRef<{ draft: VaultDraft; mappingVersion: number | null; attempt: string } | null>(null);

  const problems = draftProblems(draft, start, taken, base === null);
  const patch = patchOf(draft, start);
  /** The list now holds the entry whose save got no answer. */
  const landed = unanswered !== null && taken.includes(unanswered) ? unanswered : null;
  const nameProblem = (problems.name === "missing" && !tried) || (problems.name === "taken" && landed !== null) ? null : problems.name;
  const whole = problems.whole === "no_variables" && !tried ? null : problems.whole;
  const unsaved = (unread !== null && unread.text !== "") || (base === null ? draft.name !== "" || draft.rows.length > 0 : patch !== null);
  useUnsavedChanges(unsaved, onClose);
  const leave = useLeave();

  const conceal = useCallback(() => {
    setOpen(NO_ROWS);
    setDiffShown(false);
    setUnread(current => current && { ...current, shown: false });
  }, []);
  useConceal(true, conceal);

  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    // The browser opens a file dropped beside the field in place of the page, and the draft would be gone.
    const keep = (event: DragEvent) => { if (event.dataTransfer?.types.includes("Files")) event.preventDefault(); };
    window.addEventListener("dragover", keep);
    window.addEventListener("drop", keep);
    return () => { window.removeEventListener("dragover", keep); window.removeEventListener("drop", keep); };
  }, []);

  const step = theirs !== null ? "conflict" : review ? "review" : "edit";
  /** The field for a .env takes the focus itself. */
  const startsInSource = useRef(source);
  useEffect(() => {
    if (!startsInSource.current) heading.current?.focus();
    startsInSource.current = false;
  }, [step]);

  const change = (next: VaultDraft) => { setDraft(next); setFailure(null); setUnanswered(null); };
  const take = (values: VaultValues, fileName: string | null) => {
    const result = mergeValues(draft, start, values);
    const name = draft.name === "" && fileName !== null ? suggestedName(fileName, taken) : draft.name;
    change({ ...result.draft, name });
    setMerged({ count: Object.keys(values).length, fileName, missing: base === null ? [] : result.missing });
    if (name === "") document.getElementById(`${id}-name`)?.focus();
  };
  const takeRow = (text: string) => {
    const read = readDotenv(text, null, false);
    if ("values" in read) { take(read.values, null); return; }
    setUnread(read.unread);
    setSource(true);
  };

  const readTheirs = async () => {
    if (base === null) return;
    try {
      const { entryId, name, revision, values } = await readEntry(base.entryId);
      setTheirs({ entryId, name, revision, values });
      setFailure(null);
    } catch (cause) {
      setFailure(cause instanceof VaultFailure ? cause.message : t("vault.read.failed"));
    }
  };
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setFailure(null);
    setUnanswered(null);
    conceal();
    if (sent.current?.draft !== draft || sent.current.mappingVersion !== mappingVersion) sent.current = { draft, mappingVersion, attempt: nextAttempt() };
    const { attempt } = sent.current;
    const target = { registrationId, ...(mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion }) };
    try {
      const receipt = base === null
        ? await session.write("vault.import", { ...target, name: draft.name.trim(), values: draftValues(draft, start) }, attempt)
        : await session.write("vault.update", { ...target, entryId: base.entryId, expectedRevision: base.revision, ...patch }, attempt);
      notify(t(base === null ? "vault.saved.new" : "vault.saved.changed", { entry: receipt.name, revision: receipt.revision }));
      // The user may have discarded the draft and gone elsewhere meanwhile.
      if (mounted.current) onSaved(receipt.entryId); else onStale();
      return;
    } catch (cause) {
      if (!(cause instanceof VaultFailure)) throw cause;
      if (cause.reason !== "vault_revision_conflict") {
        setFailure(cause.message);
        if (base === null && cause.write === "unknown") setUnanswered(draft.name.trim());
      } else if (mounted.current) await readTheirs();
      onStale();
    } finally {
      setSaving(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (!maySave(problems)) {
      document.getElementById(problems.name !== null ? `${id}-name` : [...problems.rows.keys()].map(key => `${id}-rows-name-${key}`)[0] ?? "")?.focus();
      return;
    }
    if (base === null) void save();
    else if (patch !== null) { conceal(); setReview(true); }
  };
  const applyOnTop = () => {
    if (theirs === null) return;
    const next = rebaseDraft(draft, start, theirs);
    setDraft(next);
    setBase(theirs);
    setTheirs(null);
    setMerged(null);
    // What they changed may leave the draft with a problem, which only the form shows.
    setReview(patchOf(next, theirs) !== null && maySave(draftProblems(next, theirs, taken, false)));
    conceal();
  };

  const title = base === null ? t("vault.new") : t("vault.editing", { entry: base.name });
  const top = (text: string) => <h2 ref={heading} id={`${id}-heading`} tabIndex={-1} className="text-lg font-semibold break-all outline-none">{text}</h2>;

  if (theirs !== null) {
    const both = overlaps(draft, start, theirs);
    return (
      <section aria-labelledby={`${id}-heading`} className="grid min-w-0 content-start gap-4" data-vault-conflict>
        {top(t("vault.conflict.title", { entry: start.name }))}
        <Alert variant="warning"><TriangleAlert aria-hidden />
          <AlertTitle>{t("vault.conflict.meanwhile", { from: base!.revision, to: theirs.revision })}</AlertTitle>
          <AlertDescription>{t("vault.conflict.kept")}</AlertDescription></Alert>
        {theirs.name !== start.name && <p className="text-sm">{t("vault.review.renamedEntry", { from: start.name, to: theirs.name })}</p>}
        <SecretDiff label={t("vault.conflict.theirs")} before={start.values} after={theirs.values} shown={diffShown} onShow={setDiffShown}
          beforeLabel={t("vault.revision", { revision: base!.revision })} afterLabel={t("vault.revision", { revision: theirs.revision })} />
        {both.length > 0 && <p className="text-sm" data-vault-overlap>{t("vault.conflict.both", { names: both.join(", ") })}</p>}
        <FormActions>
          <Button type="button" variant="ghost" onClick={() => leave(onClose)}>{t("vault.conflict.discard")}</Button>
          <Button type="button" onClick={applyOnTop}>{t("vault.conflict.apply")}</Button>
        </FormActions>
      </section>
    );
  }

  if (review && patch !== null) {
    const values = draftValues(draft, start);
    const same = Object.keys(values).length - differing(start.values, values).names.filter(name => Object.hasOwn(values, name)).length;
    return (
      <section aria-labelledby={`${id}-heading`} className="grid min-w-0 content-start gap-4" data-vault-review>
        {top(t("vault.review.title", { entry: start.name }))}
        {patch.name !== undefined && <p className="text-sm">{t("vault.review.renamedEntry", { from: start.name, to: patch.name })}</p>}
        {renamed(draft).map(({ from, to }) => <p key={to} className="text-sm">{t("vault.review.renamedVariable", { from, to })}</p>)}
        {patch.values !== undefined && (
          <SecretDiff label={t("vault.review.changes")} before={start.values} after={values} shown={diffShown} onShow={setDiffShown} beforeLabel={t("vault.review.stored")} afterLabel={t("vault.review.after")} />
        )}
        {same > 0 && <p className="text-xs text-muted-foreground">{t("vault.review.same", { count: same })}</p>}
        <FailureNotice message={failure} />
        <FormActions>
          <Button type="button" variant="ghost" disabled={saving} onClick={() => { setReview(false); conceal(); }}><ArrowLeft aria-hidden />{t("vault.review.back")}</Button>
          <Button type="button" disabled={saving} onClick={() => void save()} data-vault-save>{saving && <Busy />}{t("vault.review.save")}</Button>
        </FormActions>
      </section>
    );
  }

  const shownRows = draft.rows.filter(row => !row.removed);
  const allOpen = shownRows.length > 0 && shownRows.every(row => open.has(row.key));
  return (
    <form aria-labelledby={`${id}-heading`} className={cn("grid min-w-0 content-start gap-5 [&_:is(input,button,textarea)]:scroll-mt-20", whole || landed || failure ? "[&_:is(input,button,textarea)]:scroll-mb-80" : "[&_:is(input,button,textarea)]:scroll-mb-28")} data-vault-editor={base?.entryId ?? "new"} onSubmit={submit} autoComplete="off" noValidate>
      <div className="grid gap-1">
        {top(title)}
        {base === null && <p className="max-w-prose text-sm text-muted-foreground">{t("vault.newHint")}</p>}
      </div>
      {base !== null && storedRevision !== null && storedRevision > base.revision && (
        <Alert variant="warning"><TriangleAlert aria-hidden /><AlertDescription className="flex flex-wrap items-center gap-2">
          <span>{t("vault.conflict.meanwhile", { from: base.revision, to: storedRevision })}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => { conceal(); void readTheirs(); }}>{t("vault.conflict.look")}</Button>
        </AlertDescription></Alert>
      )}
      <div className="grid min-w-0 gap-1.5 sm:max-w-80">
        <Label htmlFor={`${id}-name`}>{t("vault.name.label")}</Label>
        <Input id={`${id}-name`} value={draft.name} maxLength={ENTRY_NAME_LENGTH} readOnly={saving} autoComplete="off" autoCapitalize="off" spellCheck={false} placeholder="local"
          aria-invalid={nameProblem !== null || undefined} aria-describedby={`${id}-name-note`} onChange={event => change({ ...draft, name: event.target.value })} />
        <p id={`${id}-name-note`} className={nameProblem === null ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>{t(nameProblem === null ? "vault.name.hint" : NAME_PROBLEM_KEYS[nameProblem], LIMITS)}</p>
      </div>

      <div className="grid min-w-0 gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-medium">{t("vault.variables")}</h3>
          <div className="flex flex-wrap gap-2">
            {!source && <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => setSource(true)}><FileUp aria-hidden />{t(base === null ? "vault.addFrom" : "vault.updateFrom")}</Button>}
            {shownRows.length > 0 && (
              <Button type="button" variant="outline" size="sm" aria-pressed={allOpen} onClick={() => setOpen(allOpen ? NO_ROWS : new Set(shownRows.map(row => row.key)))}>
                {allOpen ? <EyeOff aria-hidden /> : <Eye aria-hidden />}{t(allOpen ? "vault.hideAll" : "vault.showAll")}
              </Button>
            )}
          </div>
        </div>
        {source && <DotenvSource unread={unread} onUnread={setUnread} disabled={saving} onValues={(values, fileName) => { take(values, fileName); setSource(false); }} />}
        {merged && (
          <div role="status" className="grid gap-2 rounded-lg border bg-muted/40 p-3 text-sm" data-vault-merged>
            <p className="break-words">{merged.fileName === null ? t("vault.merged.text", { count: merged.count }) : t("vault.merged.file", { count: merged.count, file: merged.fileName })}</p>
            {merged.missing.length > 0 && <MissingNames names={merged.missing} draft={draft} locked={saving} onChange={change} />}
          </div>
        )}
        <DraftRows id={`${id}-rows`} draft={draft} base={start} isNew={base === null} problems={problems} open={open} setOpen={setOpen} locked={saving} onChange={change} onDotenv={takeRow} />
      </div>

      {/* Stays at the edge of the window while the entry is longer, with the reason a save did not happen; the scroll margin of the form keeps a focused control out from under it. */}
      <div className="sticky bottom-0 z-10 grid gap-2 border-t bg-background pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]" data-vault-actions>
        {whole && <FailureNotice message={t(FAULT_KEYS[whole], LIMITS)} />}
        {landed === null ? <FailureNotice message={failure} /> : (
          <Alert variant="warning" data-vault-landed><TriangleAlert aria-hidden /><AlertDescription className="grid justify-items-start gap-2">
            <span>{t("vault.landed.text", { entry: landed })}</span>
            {/* The draft is what was sent, so only a text that was never read in can be lost. */}
            <Button type="button" variant="outline" size="sm" onClick={() => { if (unread === null || unread.text === "") onOpen(landed); else leave(() => onOpen(landed)); }}>{t("vault.landed.open", { entry: landed })}</Button>
          </AlertDescription></Alert>
        )}
        <FormActions>
          {base !== null && patch === null && <p className="mr-auto text-sm text-muted-foreground">{t("vault.nothingChanged")}</p>}
          <Button type="button" variant="ghost" disabled={saving} onClick={() => leave(onClose)}>{t("common.cancel")}</Button>
          <Button type="submit" disabled={saving || landed !== null || (base !== null && patch === null)} data-vault-save>{saving && <Busy />}{t(base === null ? "vault.saveNew" : "vault.review.open")}</Button>
        </FormActions>
      </div>
    </form>
  );
}

/** The variables a .env left out: they stay unless the user takes them out here. */
function MissingNames({ names, draft, locked, onChange }: { names: readonly string[]; draft: VaultDraft; locked: boolean; onChange: (draft: VaultDraft) => void }) {
  const { t } = useI18n();
  const id = useId();
  const rows = draft.rows.filter(row => row.origin !== null && names.includes(row.name));
  if (rows.length === 0) return null;
  const setRemoved = (keys: ReadonlySet<number>, removed: boolean) => onChange({ ...draft, rows: draft.rows.map(row => (keys.has(row.key) ? { ...row, removed } : row)) });
  const all = rows.length > 0 && rows.every(row => row.removed);
  return (
    <fieldset className="grid gap-2" disabled={locked} data-vault-missing>
      <legend className="mb-1 text-muted-foreground">{t("vault.merged.missing", { count: rows.length })}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1.5">
        {rows.map(row => (
          <div key={row.key} className="flex min-w-0 items-center gap-2">
            <Checkbox id={`${id}-${row.key}`} checked={row.removed} onCheckedChange={checked => setRemoved(new Set([row.key]), checked === true)} />
            <Label htmlFor={`${id}-${row.key}`} className="min-w-0 font-mono text-xs break-all">{row.name}</Label>
          </div>
        ))}
      </div>
      {rows.length > 1 && <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setRemoved(new Set(rows.map(row => row.key)), !all)}>{t(all ? "vault.merged.keepAll" : "vault.merged.removeAll")}</Button>}
    </fieldset>
  );
}

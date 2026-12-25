import { FAILURE_KEYS, reasonKey, type FailureKind, type ReadFailure } from "@/features/projects/project-management-model";
import type { TranslationKey } from "@/i18n/messages";
import { name as entryNameField } from "@/shared/contracts/configuration-fields";
import { VAULT_MAX_ENTRIES } from "@/shared/contracts/vault-operations";
import {
  VAULT_DOTENV_BYTES, VAULT_ENVIRONMENT_BYTES, VAULT_MAX_VARIABLES, VAULT_VALUE_BYTES, vaultVariableProblem, type VaultDotenvReason, type VaultVariableProblem,
} from "@/shared/contracts/vault-dotenv";
import { VAULT_AUDIT_MAX_EVENTS, type VaultEntryDto } from "@/shared/contracts/vault-results";

/**
 * The DEV Vault view without React: what a draft changes, how it survives another person's save, and what two entries
 * differ in. Nothing here keeps a value or puts one in a message.
 */

export type VaultValues = Readonly<Record<string, string>>;

/** An entry as it was read for editing; a new entry starts from an empty one. */
export interface VaultBase { readonly name: string; readonly values: VaultValues }

export interface DraftRow {
  readonly key: number;
  /** The stored variable the row stands for; null for one the user added. */
  readonly origin: string | null;
  readonly name: string;
  /** Null while the stored value stays as it is. */
  readonly value: string | null;
  readonly removed: boolean;
}

export interface VaultDraft { readonly name: string; readonly rows: readonly DraftRow[]; readonly nextKey: number }

const has = (values: object, name: string) => Object.prototype.hasOwnProperty.call(values, name);
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function startDraft(base: VaultBase): VaultDraft {
  const names = Object.keys(base.values).sort(byName);
  return { name: base.name, nextKey: names.length, rows: names.map((name, key) => ({ key, origin: name, name, value: null, removed: false })) };
}

export const addRow = (draft: VaultDraft, name = "", value = ""): VaultDraft =>
  ({ ...draft, nextKey: draft.nextKey + 1, rows: [...draft.rows, { key: draft.nextKey, origin: null, name, value, removed: false }] });

export const changeRow = (draft: VaultDraft, key: number, change: Partial<Pick<DraftRow, "name" | "value" | "removed">>): VaultDraft =>
  ({ ...draft, rows: draft.rows.map(row => (row.key === key ? { ...row, ...change } : row)) });

/** Takes a stored variable out of the entry when it is saved; a variable that was only added leaves at once. */
export const removeRow = (draft: VaultDraft, key: number): VaultDraft =>
  ({ ...draft, rows: draft.rows.flatMap(row => (row.key !== key ? [row] : row.origin === null ? [] : [{ ...row, removed: true }])) });

export const restoreRow = (draft: VaultDraft, key: number): VaultDraft =>
  changeRow(draft, key, { removed: false, value: null, name: draft.rows.find(row => row.key === key)?.origin ?? "" });

/** A row nobody typed in yet: it is not saved and not complained about. */
const blank = (row: DraftRow) => row.origin === null && row.name === "" && (row.value ?? "") === "";
const kept = (draft: VaultDraft) => draft.rows.filter(row => !row.removed && !blank(row));

export const rowValue = (row: DraftRow, base: VaultBase): string =>
  row.value ?? (row.origin !== null && has(base.values, row.origin) ? base.values[row.origin]! : "");

/** The variables the draft saves. */
export const draftValues = (draft: VaultDraft, base: VaultBase): Record<string, string> =>
  Object.fromEntries(kept(draft).map(row => [row.name, rowValue(row, base)]));

export interface VaultPatch {
  readonly name?: string;
  /** Null removes the variable. */
  readonly values?: Readonly<Record<string, string | null>>;
}

/** What an update must send, or null when the draft changes nothing. A rename removes one name and sets the other. */
export function patchOf(draft: VaultDraft, base: VaultBase): VaultPatch | null {
  const wanted = draftValues(draft, base);
  const values = Object.fromEntries([
    ...Object.keys(base.values).filter(name => !has(wanted, name)).map(name => [name, null] as const),
    ...Object.entries(wanted).filter(([name, value]) => !has(base.values, name) || base.values[name] !== value),
  ]);
  const name = draft.name.trim();
  const patch: VaultPatch = { ...(name === base.name ? {} : { name }), ...(Object.keys(values).length === 0 ? {} : { values }) };
  return Object.keys(patch).length === 0 ? null : patch;
}

export type RowMark = "added" | "changed" | "removed" | null;

export function rowMark(row: DraftRow, base: VaultBase): RowMark {
  if (row.removed) return "removed";
  if (row.origin === null) return "added";
  return row.name !== row.origin || rowValue(row, base) !== base.values[row.origin] ? "changed" : null;
}

// Problems ------------------------------------------------------------------------

export type RowProblem = VaultVariableProblem | "duplicate_name";
export type EntryNameProblem = "missing" | "invalid" | "taken";
export type DraftFault = "no_variables" | "too_many_variables" | "too_many_changes" | "environment_too_large";

export interface DraftProblems {
  readonly name: EntryNameProblem | null;
  readonly rows: ReadonlyMap<number, RowProblem>;
  /** What is wrong with the entry as a whole. */
  readonly whole: DraftFault | null;
}

export function draftProblems(draft: VaultDraft, base: VaultBase, taken: readonly string[], isNew: boolean): DraftProblems {
  const rows = new Map<number, RowProblem>();
  const live = kept(draft);
  const count = new Map<string, number>();
  for (const { name } of live) count.set(name, (count.get(name) ?? 0) + 1);
  for (const row of live) {
    // A stored variable the draft leaves alone is not sent, so an older rule cannot block the save.
    const problem = rowMark(row, base) === null ? null : vaultVariableProblem(row.name, rowValue(row, base));
    if (problem !== null) rows.set(row.key, problem);
    else if (row.name !== row.origin && count.get(row.name)! > 1) rows.set(row.key, "duplicate_name");
  }
  const name = draft.name.trim();
  const values = draftValues(draft, base);
  return {
    name: name === "" ? "missing" : !entryNameField.safeParse(name).success ? "invalid" : name !== base.name && taken.includes(name) ? "taken" : null,
    rows,
    whole: isNew && live.length === 0 ? "no_variables"
      : live.length > VAULT_MAX_VARIABLES ? "too_many_variables"
        : Object.keys(patchOf(draft, base)?.values ?? {}).length > VAULT_MAX_VARIABLES ? "too_many_changes"
          : new TextEncoder().encode(JSON.stringify(values)).byteLength > VAULT_ENVIRONMENT_BYTES ? "environment_too_large" : null,
  };
}

export const maySave = ({ name, rows, whole }: DraftProblems): boolean => name === null && rows.size === 0 && whole === null;

// A .env in a draft, and somebody else's save ---------------------------------------

/** Puts the variables of a .env into the draft. Names the text leaves out stay, and are given back in `missing`. */
export function mergeValues(draft: VaultDraft, base: VaultBase, values: VaultValues): { draft: VaultDraft; missing: string[] } {
  let next = draft;
  for (const [name, value] of Object.entries(values)) {
    const row = next.rows.find(candidate => candidate.name === name && !candidate.removed) ?? next.rows.find(candidate => candidate.origin === name && candidate.removed);
    if (!row) next = addRow(next, name, value);
    else next = changeRow(next, row.key, { name, removed: false, value: row.origin === name && base.values[name] === value ? null : value });
  }
  next = { ...next, rows: next.rows.filter(row => !blank(row)) };
  return { draft: next, missing: next.rows.filter(row => !row.removed && !has(values, row.name)).map(row => row.name) };
}

/** The draft's changes on top of `theirs`, a later state of the entry it started from. A rename alone takes their value along. */
export function rebaseDraft(draft: VaultDraft, base: VaultBase, theirs: VaultBase): VaultDraft {
  const name = draft.name.trim();
  let next = startDraft({ ...theirs, name: name === base.name ? theirs.name : draft.name });
  for (const row of draft.rows) {
    if (blank(row) || rowMark(row, base) === null) continue;
    const stored = next.rows.find(({ origin }) => origin !== null && origin === row.origin);
    if (row.removed) {
      if (stored) next = removeRow(next, stored.key);
      continue;
    }
    const value = rowValue(row, base);
    /** A variable they added under the name this row takes: the draft wins. */
    const late = has(base.values, row.name) ? undefined : next.rows.find(({ origin }) => origin === row.name);
    if (stored) {
      if (late) next = removeRow(next, late.key);
      const edited = value !== base.values[row.origin!] && value !== theirs.values[row.origin!];
      next = changeRow(next, stored.key, { name: row.name, ...(edited ? { value } : {}) });
    } else next = late ? changeRow(next, late.key, { value }) : addRow(next, row.name, value);
  }
  return next;
}

/**
 * The variables both sides changed since `base`, to different ends: applying the draft overrides them. A variable they
 * took out counts when the draft only renamed it, because it comes back under the new name.
 */
export function overlaps(draft: VaultDraft, base: VaultBase, theirs: VaultBase): string[] {
  const at = (values: VaultValues, name: string) => (has(values, name) ? values[name]! : null);
  const moves = renamed(draft);
  const moved = new Set(moves.map(({ from }) => from));
  const back = moves.filter(({ from, to }) => !has(theirs.values, from) && at(theirs.values, to) !== at(base.values, from)).map(({ from }) => from);
  return [...back, ...Object.entries(patchOf(draft, base)?.values ?? {})
    // A rename alone keeps their value, under the new name.
    .filter(([name, value]) => !moved.has(name) && at(theirs.values, name) !== at(base.values, name) && at(theirs.values, name) !== value).map(([name]) => name)].sort(byName);
}

// Differences ---------------------------------------------------------------------

export type ComparedKind = "same" | "changed" | "removed" | "added";
/** `removed` stands only on the left, `added` only on the right. */
export interface ComparedVariable { readonly name: string; readonly kind: ComparedKind }

export function compareValues(left: VaultValues, right: VaultValues): ComparedVariable[] {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(byName).map(name => ({
    name, kind: !has(right, name) ? "removed" : !has(left, name) ? "added" : left[name] === right[name] ? "same" : "changed",
  }));
}

/** The variables that differ, as the two records a field-by-field difference shows. */
export function differing(left: VaultValues, right: VaultValues): { names: string[]; before: VaultValues; after: VaultValues } {
  const names = compareValues(left, right).filter(({ kind }) => kind !== "same").map(({ name }) => name);
  const only = (values: VaultValues) => Object.fromEntries(names.flatMap(name => (has(values, name) ? [[name, values[name]!]] : [])));
  return { names, before: only(left), after: only(right) };
}

/** Stored variables the draft gives another name with their value untouched. */
export const renamed = (draft: VaultDraft): { from: string; to: string }[] =>
  kept(draft).flatMap(row => (row.origin !== null && row.name !== row.origin && row.value === null ? [{ from: row.origin, to: row.name }] : []));

// Lists ---------------------------------------------------------------------------

export interface FoundEntry { readonly entry: VaultEntryDto; /** Its variable names, those the search found first. */ readonly names: readonly string[]; readonly matched: ReadonlySet<string> }

/** Entries whose name or variable names hold every word of `query`. Values are never searched. */
export function searchEntries(entries: readonly VaultEntryDto[], query: string): FoundEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(word => word !== "");
  return [...entries].sort((a, b) => byName(a.name.toLowerCase(), b.name.toLowerCase())).flatMap(entry => {
    const title = entry.name.toLowerCase();
    if (!words.every(word => title.includes(word) || entry.variableNames.some(name => name.toLowerCase().includes(word)))) return [];
    const matched = new Set(entry.variableNames.filter(name => words.some(word => name.toLowerCase().includes(word))));
    return [{ entry, matched, names: [...entry.variableNames].sort((a, b) => Number(matched.has(b)) - Number(matched.has(a)) || byName(a, b)) }];
  });
}

/** A free entry name after the file it came from: `.env.local` gives `local`. */
export function suggestedName(fileName: string, taken: readonly string[]): string {
  const stem = fileName.replace(/^\.env\.?/i, "").replace(/\.(?:env|txt)$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 36) || "env";
  if (!taken.includes(stem)) return stem;
  for (let number = 2; ; number++) if (!taken.includes(`${stem}-${number}`)) return `${stem}-${number}`;
}

// Texts ---------------------------------------------------------------------------

/** The most characters `entryNameField` accepts. */
export const ENTRY_NAME_LENGTH = 40;

/** The limits of the contract, for every text of this view that names one. */
export const LIMITS = Object.freeze({
  entries: VAULT_MAX_ENTRIES, variables: VAULT_MAX_VARIABLES, events: VAULT_AUDIT_MAX_EVENTS, nameLength: ENTRY_NAME_LENGTH,
  valueKib: VAULT_VALUE_BYTES / 1024, textKib: VAULT_DOTENV_BYTES / 1024, entryKib: VAULT_ENVIRONMENT_BYTES / 1024,
});

export const PROBLEM_KEYS = Object.freeze({
  invalid_name: "vault.problem.invalidName",
  reserved_name: "vault.problem.reservedName",
  invalid_value: "vault.problem.invalidValue",
  value_too_long: "vault.problem.valueTooLong",
  shared_environment: "vault.problem.sharedEnvironment",
  duplicate_name: "vault.problem.duplicateName",
  text_too_long: "vault.problem.textTooLong",
  not_an_assignment: "vault.problem.notAnAssignment",
  needs_quotes: "vault.problem.needsQuotes",
  unclosed_quote: "vault.problem.unclosedQuote",
  too_many_variables: "vault.problem.tooManyVariables",
  no_variables: "vault.problem.noVariables",
} as const satisfies Record<VaultDotenvReason | RowProblem, TranslationKey>);

export const FAULT_KEYS = Object.freeze({
  no_variables: "vault.fault.noVariables",
  too_many_variables: "vault.problem.tooManyVariables",
  too_many_changes: "vault.fault.tooManyChanges",
  environment_too_large: "vault.fault.tooLarge",
} as const satisfies Record<DraftFault, TranslationKey>);

export const NAME_PROBLEM_KEYS = Object.freeze({
  missing: "vault.name.missing", invalid: "vault.name.invalid", taken: "vault.name.taken",
} as const satisfies Record<EntryNameProblem, TranslationKey>);

/** Explanations of the reasons the Vault operations release. */
const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  vault_unavailable: "vault.reason.unavailable",
  vault_unreadable: "vault.reason.unreadable",
  vault_recovery_key_unavailable: "vault.reason.recoveryKeyUnavailable",
  vault_recovery_key_unchanged: "vault.reason.recoveryKeyUnchanged",
  vault_entry_not_found: "vault.reason.entryNotFound",
  vault_revision_conflict: "vault.reason.revisionConflict",
  vault_name_taken: "vault.name.taken",
  vault_limit: "vault.reason.limit",
  vault_conflict: "vault.reason.conflict",
  invalid_vault_input: "vault.reason.invalidInput",
  invalid_vault_dotenv: "vault.reason.invalidInput",
});
type Translate = (key: TranslationKey, values?: Readonly<Record<string, string | number>>) => string;
const explained = (reason: string | null) => (reason !== null && has(REASON_KEYS, reason) ? REASON_KEYS[reason]! : null);

/** What a refused write says: the Vault's own reason alone where there is one, otherwise its kind and reason. */
export function vaultWriteFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, t: Translate): string {
  const own = explained(reason);
  if (own !== null && kind !== "unknown" && kind !== "committed") return t(own, LIMITS);
  const other = own ?? reasonKey(reason);
  return other === null ? t(FAILURE_KEYS[kind]) : `${t(FAILURE_KEYS[kind])} ${t(other, LIMITS)}`;
}

const READ_KEYS = Object.freeze({
  access: "vault.read.access", busy: "vault.read.busy", unavailable: "vault.read.unavailable", failed: "vault.read.failed",
} as const satisfies Record<ReadFailure, TranslationKey>);

export function vaultReadFailureText(failure: ReadFailure, reason: string | null, t: Translate): string {
  return t(explained(reason) ?? READ_KEYS[failure], LIMITS);
}

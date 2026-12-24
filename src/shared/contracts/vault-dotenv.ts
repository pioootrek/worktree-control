/**
 * The dotenv dialect of the DEV Vault, shared by the controller, the CLI and
 * the browser. Browser-safe: it imports nothing.
 *
 * One `NAME=value` per line, `#` comment lines and an optional `export`. There
 * is no interpolation, escape or multiline value, so every accepted text means
 * the same to other dotenv readers. A problem names a line and a fixed reason,
 * never the text.
 */

export const VAULT_DOTENV_BYTES = 32 * 1024;
export const VAULT_VALUE_BYTES = 8192;
export const VAULT_MAX_VARIABLES = 100;
/** `canonicalJson` of one entry's variables. */
export const VAULT_ENVIRONMENT_BYTES = 48 * 1024;
const MAX_PROBLEMS = 20;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ASSIGNMENT = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,127})=(.*)$/;
/** Everything but a tab. A value is one line. */
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** Names the controller or a runtime gives a meaning, and names that cannot be keys of a JSON record. */
const RESERVED = new Set([
  "PORT", "NODE_ENV", "PATH", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME",
  "HOME", "TMPDIR", "BASH_ENV", "ENV", "SHELLOPTS", "IFS", "__proto__", "constructor", "toJSON",
]);
const RESERVED_PREFIX = /^(?:DYLD_|WORKTREE_CONTROL_|WORKTREE_SWITCHER_)/;
const STAGE_NAME = /^(?:APP_ENV|ENVIRONMENT|DEPLOYMENT_ENV|STAGE)$/;
const SHARED_STAGE = /^(?:prod(?:uction)?|stag(?:e|ing))$/i;

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

export type VaultVariableProblem = "invalid_name" | "reserved_name" | "invalid_value" | "value_too_long" | "shared_environment";

/** Why a variable cannot be stored, or null. `shared_environment`: it names a staging or production environment. */
export function vaultVariableProblem(name: string, value: string): VaultVariableProblem | null {
  if (!IDENTIFIER.test(name)) return "invalid_name";
  if (RESERVED.has(name) || RESERVED_PREFIX.test(name)) return "reserved_name";
  if (CONTROL.test(value) || ILL_FORMED.test(value)) return "invalid_value";
  if (value.length > VAULT_VALUE_BYTES || bytes(value) > VAULT_VALUE_BYTES) return "value_too_long";
  if (STAGE_NAME.test(name) && SHARED_STAGE.test(value.trim())) return "shared_environment";
  return null;
}

export type VaultDotenvReason = VaultVariableProblem | "text_too_long" | "not_an_assignment" | "duplicate_name" | "needs_quotes"
  | "unclosed_quote" | "too_many_variables" | "no_variables";
/** `line` starts at 1; 0 is the text as a whole. */
export interface VaultDotenvProblem { readonly line: number; readonly reason: VaultDotenvReason }
export type VaultDotenv = { readonly ok: true; readonly values: Record<string, string> }
  | { readonly ok: false; readonly problems: readonly VaultDotenvProblem[] };

/** The literal of one right-hand side, or why it has none. */
function literal(tail: string): { value: string } | { reason: VaultDotenvReason } {
  const text = tail.trim(), quote = text[0];
  if (quote === "'" || quote === "\"") {
    if (text.length < 2 || text.at(-1) !== quote) return { reason: "unclosed_quote" };
    const value = text.slice(1, -1);
    if (value.includes(quote)) return { reason: "unclosed_quote" };
    // Other readers expand these between double quotes.
    if (quote === "\"" && /[\\$`]/.test(value)) return { reason: "needs_quotes" };
    return { value };
  }
  return /[\s"'\\#`$]/.test(text) ? { reason: "needs_quotes" } : { value: text };
}

export function parseVaultDotenv(input: string): VaultDotenv {
  if (input.length > VAULT_DOTENV_BYTES || bytes(input) > VAULT_DOTENV_BYTES) return { ok: false, problems: [{ line: 0, reason: "text_too_long" }] };
  const values = new Map<string, string>(), problems: VaultDotenvProblem[] = [];
  let line = 0;
  for (const raw of input.split(/\r?\n/)) {
    line++;
    const text = raw.trim();
    if (!text || text.startsWith("#")) continue;
    const refuse = (reason: VaultDotenvReason) => { if (problems.length < MAX_PROBLEMS) problems.push({ line, reason }); };
    const match = ASSIGNMENT.exec(text);
    if (!match) { refuse("not_an_assignment"); continue; }
    const [, name, tail] = match, read = literal(tail);
    if ("reason" in read) { refuse(read.reason); continue; }
    const problem = vaultVariableProblem(name, read.value);
    if (problem) { refuse(problem); continue; }
    if (values.has(name)) { refuse("duplicate_name"); continue; }
    if (values.size === VAULT_MAX_VARIABLES) { refuse("too_many_variables"); break; }
    values.set(name, read.value);
  }
  if (problems.length > 0) return { ok: false, problems };
  if (values.size === 0) return { ok: false, problems: [{ line: 0, reason: "no_variables" }] };
  return { ok: true, values: Object.fromEntries([...values].sort(([a], [b]) => a < b ? -1 : 1)) };
}

/** The text `parseVaultDotenv` reads back. `omitted` names the values no quoting of this dialect can carry. */
export function formatVaultDotenv(values: Readonly<Record<string, string>>): { text: string; omitted: string[] } {
  const lines: string[] = [], omitted: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    if (!/[\s"'\\#`$]/.test(value)) lines.push(`${name}=${value}`);
    else if (!value.includes("'")) lines.push(`${name}='${value}'`);
    else if (!/["\\$`]/.test(value)) lines.push(`${name}="${value}"`);
    else omitted.push(name);
  }
  return { text: lines.length ? `${lines.join("\n")}\n` : "", omitted };
}

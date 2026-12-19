import type { Readable } from "node:stream";
import { readPrivateBoundedFile } from "../server/private-storage";
import { decodeProviderJson, PROVIDER_INPUT_LIMIT } from "../server/authentication-provider-configuration";
import type { AccountProviderOperationId } from "../server/modules/operations";
import { readProviderStdin } from "./auth-provider-input";

/** The account verbs whose input holds provider secrets (D3-1d): never an argument, always protected input. */
export const ACCOUNT_PROVIDER_VERBS: Readonly<Record<"enroll" | "recover", AccountProviderOperationId>> = Object.freeze({
  enroll: "account.enroll", recover: "account.recover",
});
export type AccountProviderVerb = keyof typeof ACCOUNT_PROVIDER_VERBS;

export function isAccountProviderVerb(verb: unknown): verb is AccountProviderVerb {
  return typeof verb === "string" && Object.prototype.hasOwnProperty.call(ACCOUNT_PROVIDER_VERBS, verb);
}

/** Where the JSON object comes from: standard input that is not a terminal, or a private file. */
export type AccountProviderSource = { kind: "stdin" } | { kind: "file"; path: string };

export interface AccountProviderArguments {
  operation: AccountProviderOperationId;
  accountId: string;
  source: AccountProviderSource;
  idempotencyKey?: string; dataDir?: string; stateDir?: string;
}

const VALUE_FLAGS: readonly string[] = Object.freeze(["--input-file", "--idempotency-key", "--data-dir", "--state-dir"]);

/**
 * The arguments after `account enroll` or `account recover`: the account ID
 * first (not starting with `--`), then exactly one of `--input-stdin` (no
 * value) and `--input-file PATH`, optionally `--idempotency-key KEY` and the
 * two path options. Every value flag takes exactly the next argument,
 * verbatim. A flag given twice, an unknown flag (a password, an email or any
 * other secret flag included), a missing value, both sources or none is a
 * usage error, raised before anything is read. `usage` builds that error; it
 * never contains an argument.
 */
export function parseAccountProviderArguments(verb: AccountProviderVerb, rest: readonly string[], usage: () => Error): AccountProviderArguments {
  const [accountId, ...flags] = rest;
  if (accountId === undefined || accountId.startsWith("--")) throw usage();
  const values = new Map<string, string | true>();
  for (let index = 0; index < flags.length; index++) {
    const flag = flags[index]!;
    if (values.has(flag)) throw usage();
    if (flag === "--input-stdin") { values.set(flag, true); continue; }
    if (!VALUE_FLAGS.includes(flag)) throw usage();
    const value = flags[++index];
    if (value === undefined) throw usage();
    values.set(flag, value);
  }
  const stdin = values.has("--input-stdin"), file = values.get("--input-file") as string | undefined;
  if (stdin === (file !== undefined)) throw usage();
  const text = (flag: string) => values.get(flag) as string | undefined;
  return {
    operation: ACCOUNT_PROVIDER_VERBS[verb], accountId,
    source: stdin ? { kind: "stdin" } : { kind: "file", path: file! },
    ...(values.has("--idempotency-key") ? { idempotencyKey: text("--idempotency-key")! } : {}),
    ...(values.has("--data-dir") ? { dataDir: text("--data-dir")! } : {}),
    ...(values.has("--state-dir") ? { stateDir: text("--state-dir")! } : {}),
  };
}

/** Why protected input was refused. The supplied bytes, the path and any lower error are never part of it. */
export class AccountProviderInputError extends Error {
  constructor(readonly reason: "input_terminal" | "input_unreadable" | "invalid_input") {
    super(`Account provider input refused: ${reason}.`);
    this.name = "AccountProviderInputError";
  }
}

/**
 * Reads the protected input of one command and returns the operation input:
 * the account ID from the arguments and the fields of the JSON object.
 *
 * Standard input must not be a terminal (an echoing terminal would show the
 * password) and is read up to `PROVIDER_INPUT_LIMIT` bytes with the provider
 * commands' own reader and timeout. A file must be an absolute, private,
 * regular file of the current user, read with the same bound. The bytes are
 * then strict UTF-8 JSON of bounded depth and field count without duplicate
 * keys (`decodeProviderJson`), and must be a plain object without `accountId`:
 * the account is named only by the argument. Every field is the operation's to
 * validate. Nothing read is ever echoed.
 */
export async function readAccountProviderInput(accountId: string, source: AccountProviderSource,
  stdin: Readable & { isTTY?: boolean } = process.stdin): Promise<Record<string, unknown>> {
  let bytes: Buffer;
  if (source.kind === "stdin") {
    if (stdin.isTTY) throw new AccountProviderInputError("input_terminal");
    try { bytes = await readProviderStdin(stdin); } catch { throw new AccountProviderInputError("input_unreadable"); }
  } else {
    try { bytes = readPrivateBoundedFile(source.path, PROVIDER_INPUT_LIMIT); } catch { throw new AccountProviderInputError("input_unreadable"); }
  }
  let body: unknown;
  try { body = decodeProviderJson(bytes); } catch { throw new AccountProviderInputError("invalid_input"); }
  if (body === null || typeof body !== "object" || Array.isArray(body) || Object.getPrototypeOf(body) !== Object.prototype
    || Object.prototype.hasOwnProperty.call(body, "accountId")) throw new AccountProviderInputError("invalid_input");
  // Spread defines own data properties, so a decoded "__proto__" key stays an ordinary field.
  return { accountId, ...(body as Record<string, unknown>) };
}

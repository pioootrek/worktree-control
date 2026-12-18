import {
  ACCOUNT_PASSWORD_MAX_LENGTH, ACCOUNT_PASSWORD_MIN_LENGTH, ACCOUNT_PROVIDER_TEXT_LENGTH, accountId,
  type AccountEnrollInput, type AccountId, type AccountProviderReceipt, type AccountRecoverInput,
} from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/shared/contracts/operator-provenance";
import { trustedAuthor, verifyAuthorRow, type AuthorKind, type AuthorMethod } from "./author";
import { OperationError } from "./errors";
import type { EffectScope, MutationOperation, Receipt } from "./operation";
import { canonicalJson, pick } from "./release";
import { installation, type OperationRequirement } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * Provider account administration (D3-1d): `account.enroll` and
 * `account.recover` (dispositions 3.11, 4.3 and 4.8; rows 11.35 and 11.36).
 *
 * Both require `installation accounts:manage`, are human-only (`agents:
 * false`) and need a fresh login (full authority, the operator on the unix
 * socket or under the offline lock, is exempt); a human may recover its own
 * account. They act on better-auth accounts only (`requiresAccounts`: open
 * and token mode answer `unavailable`/`accounts_not_enabled`), are never on
 * the worker listener, retain their result for replay and declare their
 * commit point. On MCP they are `M†`, filtered to full authority by the
 * request adapter. Factor enrollment, sign-in, password change and the other
 * ceremonies stay on the provider's specialized routes; provider status and
 * configure stay local commands.
 *
 * Both carry a password and are secret-bearing (`29cf8fa5` delta 7). The
 * runner keeps a keyed digest of the input, never its text, and retains the
 * receipt `{ accountId, revision }` alone. `revision` is a fresh random ID of
 * this change (32 lowercase hexadecimal digits), handed to the provider, which
 * records it with the trusted author in the change's audit event in the same
 * transaction. First response and replay both release exactly that receipt:
 * never the password, the email, the name, factor data or a current state.
 *
 * The effect is the declared provider mode. Its handler runs outside core
 * admission and calls the provider port, which takes the provider's exclusive
 * borrow of the store's sole connection, hashes the password and then calls
 * the two synchronous hooks, each inside `runControllerOperation` of that
 * borrow:
 *
 * 1. `commit()`, after hashing and before the provider opens its transaction:
 *    the stored author and the target are checked, then the runner's
 *    `commit()` takes a fresh decision (authority, eligibility, cancellation)
 *    and writes the durable `started` record. Every refusal here keeps its
 *    category with effect `not_started`.
 * 2. `recheck()`, once at SQL entry inside the provider's transaction, before
 *    its first write: the runner's `recheck()` decides again, then the
 *    stored author and the target are checked again. A refusal here is past
 *    the commit point; it is never reported as `not_started`.
 *
 * Every hook refusal is remembered, so a provider that wraps or sanitizes the
 * error it receives cannot change what the caller is told. A provider that
 * resolves without both hooks, calls one twice, out of order or after the
 * handler settled, is a contract violation: `internal`, and past the commit
 * point an unknown outcome. The handler itself issues no SQL: the store is
 * read only inside the hooks.
 *
 * Target refusals, after the stored author (`internal`/`author_unverified`),
 * in this order and identical in bootstrap's preflight
 * (`assertAccountProviderTarget`, given `hooks.author`): `not_found`/`account_not_found` (no
 * principal, or one that is no account: worker, installation, the reserved
 * operator, a retired owner), `invalid_request`/`invalid_account_kind` (an
 * agent) and `conflict`/`account_disabled` (a disabled human). The provider
 * port adds its own safe refusals (`subject_conflict`, `email_in_use`,
 * `not_linked`, `recovery_unavailable`, ...); without a provider the
 * handler answers `unavailable`/`provider_unavailable` before anything else.
 */

/** The store port (`SqliteStateStore.accountAdministration()`): only `principal` is used, inside the hooks. */
export interface AccountProviderStore {
  /** The stored `{ kind, status }` of a principal, or null. */
  principal(id: string): unknown;
}

/**
 * What the provider port receives besides the input. `author` is the trusted
 * author (S2 attribution) and `revision` the change's ID; both go into the
 * change's audit event, in the provider's transaction. `commit` and `recheck`
 * are synchronous and must each be called exactly once, in that order,
 * inside `runControllerOperation` of the provider's borrow: `commit` after
 * hashing and outside any transaction, `recheck` at SQL entry inside the
 * transaction. A thrown hook ends the effect: the provider writes nothing
 * more and rejects (with that error or any other; the handler reports the
 * hook's own refusal).
 */
export interface AccountProviderHooks {
  readonly author: { readonly principalId: string; readonly authenticationMethod: string };
  readonly revision: string;
  readonly signal?: AbortSignal;
  commit(): void;
  recheck(): void;
}

/**
 * The provider, adapted by bootstrap: safe provider failures become
 * `OperationError`s, everything else stays untyped (`internal`, or an
 * unknown outcome past the commit point). Resolves with nothing.
 */
export interface AccountProviderPort {
  enroll(input: AccountEnrollInput, hooks: AccountProviderHooks): Promise<void>;
  recover(input: AccountRecoverInput, hooks: AccountProviderHooks): Promise<void>;
}

export interface AccountProviderOperationPorts {
  store: AccountProviderStore;
  /** A new change revision: 32 lowercase hexadecimal digits (`randomBytes(16)` in production). */
  revision(): string;
  /** Null when no provider is configured or loadable: `unavailable`/`provider_unavailable`. */
  provider: AccountProviderPort | null;
}

/**
 * Scope of the declared provider effect: the runner's synchronous `commit()`
 * (a fresh decision, then the `started` record; the active borrow outside any
 * transaction) and `recheck()` (a fresh decision inside the transaction).
 */
type ProviderCommitScope = EffectScope & { commit(): void; recheck(): void };

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const REVISION = /^[0-9a-f]{32}$/;
const EMAIL = /^[^\s@]+@[^\s@]+$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Every principal kind the schema allows; only `human` is enrolled with the provider. */
const PRINCIPAL_KINDS: readonly unknown[] = Object.freeze(["owner", "human", "agent", "worker", "installation", "operator"]);

const invalid = (reason: string) => new OperationError("invalid_request", reason);
const corrupt = (reason: string) => new OperationError("internal", reason);

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch { throw corrupt(reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/** A plain object of data properties whose own keys are all in `allowed`. */
function plainObject(raw: unknown, allowed: readonly string[], failure: (unexpected: boolean) => OperationError): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw failure(false);
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw failure(false);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw failure(true);
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !("value" in descriptor)) throw failure(false);
  }
  return raw as Record<string, unknown>;
}
const inputObject = (raw: unknown, allowed: readonly string[]) => plainObject(raw, allowed, unexpected => invalid(unexpected ? "unexpected_input" : "invalid_input"));

function inputAccountId(value: unknown): AccountId {
  if (typeof value !== "string" || !ID.test(value)) throw invalid("invalid_account_id");
  return accountId(value);
}
/** Text without control characters or lone surrogates, trimmed, 1 to 1024 code units. */
function inputText(value: unknown, reason: string): string {
  if (typeof value !== "string" || CONTROL.test(value) || LONE_SURROGATE.test(value)) throw invalid(reason);
  const text = value.trim();
  if (text.length < 1 || text.length > ACCOUNT_PROVIDER_TEXT_LENGTH) throw invalid(reason);
  return text;
}
/** Trimmed, then lowercased; `local@domain` without whitespace and with exactly one `@`. */
function inputEmail(value: unknown): string {
  const email = inputText(value, "invalid_email").toLowerCase();
  // Lowercasing can lengthen a string; the bound applies to what is stored.
  if (email.length > ACCOUNT_PROVIDER_TEXT_LENGTH || !EMAIL.test(email)) throw invalid("invalid_email");
  return email;
}
/** Exactly as given: 12 to 256 UTF-16 code units, no lone surrogates, never trimmed or normalized. */
function inputPassword(value: unknown): string {
  if (typeof value !== "string" || value.length < ACCOUNT_PASSWORD_MIN_LENGTH || value.length > ACCOUNT_PASSWORD_MAX_LENGTH
    || LONE_SURROGATE.test(value)) throw invalid("invalid_password");
  return value;
}
function inputFactors(value: unknown): "preserve" | "reset" {
  if (value === undefined) return "preserve";
  if (value !== "preserve" && value !== "reset") throw invalid("invalid_factors");
  return value;
}

const ENROLL_KEYS = Object.freeze(["accountId", "email", "name", "password"] as const);
const RECOVER_KEYS = Object.freeze(["accountId", "newPassword", "factors"] as const);

/** A fresh frozen input with exactly the contract's keys; `factors` is always explicit. */
function parseEnroll(raw: unknown): AccountEnrollInput {
  const input = inputObject(raw, ENROLL_KEYS);
  return Object.freeze({
    accountId: inputAccountId(input.accountId), email: inputEmail(input.email), name: inputText(input.name, "invalid_name"), password: inputPassword(input.password),
  });
}
function parseRecover(raw: unknown): AccountRecoverInput {
  const input = inputObject(raw, RECOVER_KEYS);
  return Object.freeze({ accountId: inputAccountId(input.accountId), newPassword: inputPassword(input.newPassword), factors: inputFactors(input.factors) });
}

// ---------------------------------------------------------------------------
// Released DTO

const RECEIPT_KEYS = Object.freeze(["accountId", "revision"] as const);

/** The receipt: exactly its two fields, each valid. Released, retained, replayed and checked by the CLI alike. */
function receiptOf(value: unknown): AccountProviderReceipt {
  const source = plainObject(value, RECEIPT_KEYS, () => corrupt("invalid_account_receipt"));
  if (Object.keys(source).length !== RECEIPT_KEYS.length) throw corrupt("invalid_account_receipt");
  const id = source.accountId, revision = source.revision;
  if (typeof id !== "string" || !ID.test(id) || id === OPERATOR_PRINCIPAL_ID || typeof revision !== "string" || !REVISION.test(revision)) {
    throw corrupt("invalid_account_receipt");
  }
  return pick({ accountId: accountId(id), revision }, RECEIPT_KEYS);
}

// ---------------------------------------------------------------------------
// Target checks

/** The stored kinds that verify an author, by its method, exactly as `trustedAuthor` derives them. */
const AUTHOR_KINDS: Readonly<Record<string, readonly AuthorKind[]>> = Object.freeze({
  provider_session: Object.freeze(["human"] as const), agent_token: Object.freeze(["agent"] as const),
  installation_token: Object.freeze(["installation"] as const), none: Object.freeze(["installation"] as const),
  local_socket: Object.freeze([OPERATOR_PRINCIPAL_KIND]), local_lock: Object.freeze([OPERATOR_PRINCIPAL_KIND]),
});

/** The stored `{ kind, status }` of the named principal, or null. */
function principalOf(store: AccountProviderStore, id: string): { kind: unknown; status: "active" | "revoked" } | null {
  const row = port(() => store.principal(id), "principal_read_failed");
  if (row === null) return null;
  const kind = own(row, "kind"), status = own(row, "status");
  if (!PRINCIPAL_KINDS.includes(kind) || (status !== "active" && status !== "revoked")) throw corrupt("invalid_stored_account");
  return { kind, status: status as "active" | "revoked" };
}

/**
 * The stored author and the target of an enrollment or recovery, checked
 * synchronously: inside an admitted core phase (bootstrap's preflight, before
 * the provider hashes anything) or inside `runControllerOperation` of the
 * provider's borrow (the hooks). Throws the refusal; see the module comment.
 */
export function assertAccountProviderTarget(store: AccountProviderStore, target: string,
  author: { readonly principalId: string; readonly authenticationMethod: string }): void {
  // The trusted author's stored row: active and of the kind its method names (the table of `trustedAuthor`).
  const kinds = typeof author?.authenticationMethod === "string" && Object.prototype.hasOwnProperty.call(AUTHOR_KINDS, author.authenticationMethod)
    ? AUTHOR_KINDS[author.authenticationMethod] : undefined;
  if (!kinds || typeof author.principalId !== "string") throw corrupt("author_unverified");
  verifyAuthorRow({ principalId: author.principalId, authenticationMethod: author.authenticationMethod as AuthorMethod, kinds },
    port(() => store.principal(author.principalId), "principal_read_failed"));
  const account = principalOf(store, target);
  // No principal, a worker, the installation principal, the reserved operator or a retired owner: no account.
  if (account === null || (account.kind !== "human" && account.kind !== "agent")) throw new OperationError("not_found", "account_not_found");
  if (account.kind === "agent") throw invalid("invalid_account_kind");
  // Recovery does not by itself re-enable a disabled account; enrollment never links one.
  if (account.status !== "active") throw new OperationError("conflict", "account_disabled");
}

// ---------------------------------------------------------------------------
// Definitions

const REQUIREMENT: OperationRequirement = Object.freeze({ require: installation("accounts:manage"), agents: false, freshLogin: true });
/** Never the worker listener. MCP (`M†`) is filtered to full authority by its request adapter. */
const EXCLUDED = Object.freeze(["worker"] as const);
const NO_RESOURCES = () => Object.freeze({});

type ProviderCall<I> = (provider: AccountProviderPort, input: I, hooks: AccountProviderHooks) => unknown;

/**
 * The declared provider effect shared by both operations. See the module
 * comment for the order of the hooks and what each one checks.
 */
async function provide<I extends { accountId: AccountId }>(ports: AccountProviderOperationPorts, call: ProviderCall<I>, input: I,
  scope: ProviderCommitScope): Promise<AccountProviderReceipt> {
  const { store, provider } = ports;
  // 1. Before the provider: nothing here reads the store.
  if (provider === null) throw new OperationError("unavailable", "provider_unavailable");
  if (typeof scope?.commit !== "function" || typeof scope.recheck !== "function") throw corrupt("invalid_provider_scope");
  const author = trustedAuthor(scope.authority);
  const revision = port(() => ports.revision(), "revision_failed");
  if (typeof revision !== "string" || !REVISION.test(revision)) throw corrupt("revision_failed");

  const state = { committed: false, rechecked: false, closed: false, refusal: undefined as unknown };
  /** Remembers a hook's refusal before rethrowing it unchanged; the first one wins. */
  const refuse = (error: unknown): never => {
    if (state.refusal === undefined) state.refusal = error;
    throw error;
  };
  const check = () => assertAccountProviderTarget(store, input.accountId, author);
  const hooks: AccountProviderHooks = Object.freeze({
    author: Object.freeze({ principalId: author.principalId, authenticationMethod: author.authenticationMethod }),
    revision,
    ...(scope.signal ? { signal: scope.signal } : {}),
    commit(): void {
      if (state.closed) refuse(corrupt("provider_hooks_closed"));
      if (state.committed || state.refusal !== undefined) refuse(corrupt("provider_hook_order"));
      // The author and the target, then the runner's fresh decision and the `started` record.
      try { check(); scope.commit(); } catch (error) { refuse(error); }
      state.committed = true;
    },
    recheck(): void {
      if (state.closed) refuse(corrupt("provider_hooks_closed"));
      if (!state.committed || state.rechecked || state.refusal !== undefined) refuse(corrupt("provider_hook_order"));
      state.rechecked = true;
      // The runner's fresh decision inside the transaction, then the author and the target again.
      try { scope.recheck(); check(); } catch (error) { refuse(error); }
    },
  });

  // 2. The provider: its borrow, the hash, `commit`, its transaction with `recheck`, the write and the audit.
  let failure: { error: unknown } | null = null;
  try {
    const pending = call(provider, input, hooks);
    if (!isThenable(pending)) throw corrupt("provider_not_asynchronous");
    const value: unknown = await pending;
    if (value !== undefined) throw corrupt("provider_result_invalid");
  } catch (error) {
    failure = { error };
  } finally {
    state.closed = true;
  }
  // A hook's own refusal, whatever the provider rejected with; otherwise the provider's error.
  if (failure) throw state.refusal !== undefined ? state.refusal : failure.error;
  const receipt = { accountId: input.accountId, revision };
  // Resolved without crossing the commit point (no `commit`, or one it refused): the provider may
  // have written without its checks. A declared effect that settles without its commit point is
  // `outcome_unknown`/`commit_point_not_declared` and releases nothing (decision N); throwing here
  // instead would report `not_started`.
  if (!state.committed) return receipt;
  // Past the commit point without the SQL-entry recheck, or past a refusal the provider ignored: unknown.
  if (!state.rechecked || state.refusal !== undefined) throw corrupt("provider_hook_skipped");
  return receipt;
}

const SECRET = Object.freeze({
  // Retained: the receipt only. `receiptOf` copies exactly its two fields.
  receipt(result: AccountProviderReceipt): Receipt {
    const receipt = receiptOf({ accountId: own(result, "accountId"), revision: own(result, "revision") });
    return { accountId: receipt.accountId, revision: receipt.revision };
  },
  projectReceipt: (receipt: Receipt): AccountProviderReceipt => receiptOf(receipt),
});

function providerOperation<I extends { accountId: AccountId }>(id: AccountProviderOperationId, parse: (raw: unknown) => I, call: ProviderCall<I>,
  ports: AccountProviderOperationPorts): MutationOperation<I, AccountProviderReceipt, AccountProviderReceipt> {
  return {
    id, kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: REQUIREMENT,
    retain: true,
    parse,
    resources: NO_RESOURCES,
    effect: {
      mode: "provider",
      commitPoint: "declared",
      run: (input: I, scope: ProviderCommitScope): Promise<AccountProviderReceipt> => provide(ports, call, input, scope),
    },
    secret: SECRET,
    publicKeys: RECEIPT_KEYS,
    project: receiptOf,
  };
}

/** The two provider account operation IDs, sorted. */
export const ACCOUNT_PROVIDER_OPERATION_IDS = Object.freeze(["account.enroll", "account.recover"] as const);
export type AccountProviderOperationId = typeof ACCOUNT_PROVIDER_OPERATION_IDS[number];

const PARSERS: Readonly<Record<AccountProviderOperationId, (raw: unknown) => object>> = Object.freeze({
  "account.enroll": parseEnroll,
  "account.recover": parseRecover,
});
const known = (operationId: string): operationId is AccountProviderOperationId => Object.prototype.hasOwnProperty.call(PARSERS, operationId);

/**
 * Whether `value` is exactly the receipt that `operationId` releases (first
 * response and replay alike): its two fields and nothing else, each valid.
 * For a client of the private socket (the CLI), which must neither echo nor
 * accept a reply the operation could not have released.
 */
export function isReleasedAccountProviderResult(operationId: string, value: unknown): boolean {
  if (!known(operationId)) return false;
  try { return canonicalJson(receiptOf(value)) === canonicalJson(value); } catch { return false; }
}

/**
 * Whether `value` is a whole input (with `accountId`) that `operationId`
 * accepts, by the same static check its parse applies. The CLI reads the
 * secret part from protected input and adds the positional account ID; it
 * checks the result here before sending it, never echoing it.
 */
export function isAccountProviderInput(operationId: string, value: unknown): boolean {
  if (!known(operationId)) return false;
  try { PARSERS[operationId](value); return true; } catch { return false; }
}

/** The two frozen definitions over bootstrap's ports. */
export function createAccountProviderOperations(ports: AccountProviderOperationPorts) {
  const store = ports?.store, provider = ports?.provider;
  if (!store || typeof store.principal !== "function" || typeof ports.revision !== "function"
    || provider === undefined || (provider !== null && (typeof provider.enroll !== "function" || typeof provider.recover !== "function"))) {
    throw new TypeError("Invalid account provider operation ports.");
  }
  // Captured once: a later change of the ports object changes nothing registered.
  const fixed: AccountProviderOperationPorts = Object.freeze({ store, revision: ports.revision, provider });
  return Object.freeze({
    enroll: Object.freeze(providerOperation("account.enroll", parseEnroll,
      (target, input: AccountEnrollInput, hooks) => target.enroll(input, hooks), fixed)),
    recover: Object.freeze(providerOperation("account.recover", parseRecover,
      (target, input: AccountRecoverInput, hooks) => target.recover(input, hooks), fixed)),
  });
}

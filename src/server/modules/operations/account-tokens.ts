import { createHash } from "node:crypto";
import {
  accountId, type AccountId, type AccountTokenIssueResult, type AccountTokenReceipt, type AccountTokenRevokeResult,
} from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { trustedAuthor, verifyAuthorRow } from "./author";
import { OperationError, portFailure } from "./errors";
import type { AdmittedCommitScope, MutationOperation, Receipt } from "./operation";
import { canonicalJson, pick } from "./release";
import { installation, type OperationRequirement } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * Agent token administration (D3-1c): `account.token_issue` and
 * `account.token_revoke` (dispositions 3.11 and 4.3, OPEN-20).
 *
 * Both require `installation accounts:manage`, are human-only (`agents:
 * false`), need a fresh login (full authority is exempt), act on better-auth
 * accounts only (`requiresAccounts`: open and token mode answer
 * `unavailable`/`accounts_not_enabled`), are never on the worker listener,
 * retain their result for replay and declare their commit point. On MCP they
 * are `M†`, filtered to full authority by the request adapter.
 *
 * `account.token_issue` is secret-bearing (`29cf8fa5` delta 7). The token is
 * generated here, `wts_<tokenId>_<64 hex>`, and only its SHA-256 verifier (the
 * whole wire token, as the agent token verifier hashes it) reaches the store,
 * which in one transaction revokes every active token of the account and
 * stores the new one. The first response delivers the token once. The runner
 * retains only the receipt `{ accountId, tokenId, expiresAt }`, and a replay
 * releases that receipt alone: never the token, never a current status, so a
 * replay after a later rotation cannot present a superseded token as current.
 * A lost response is repaired by issuing again (under a new key), which
 * replaces the token.
 *
 * Each mutation is one admitted phase on the store owner's sole connection:
 * the preconditions are read, the commit point is crossed (the durable
 * `started` record, outside any transaction) and the write runs in one store
 * transaction that re-reads the same preconditions, with no await in between.
 * Refusals before the commit point: `account_not_found` (no principal, or
 * one that is no account), `invalid_token_recipient` (a human),
 * `account_disabled` (an issue to a disabled agent), `invalid_token_expiry`
 * (an expiry not after the phase clock; checked here, not at parse, so an old
 * receipt still replays) and `token_not_found` (a revoke naming no
 * `agent_token` of that agent account: unknown, another account's, an owner's
 * or a worker's). A revoke of a disabled account's or an already revoked token
 * is allowed; the latter changes nothing. Everything the write re-checks is
 * checked first, so that a write refused past the commit point means a
 * concurrent change, never a fact this phase could have read: the phase clock
 * as a canonical instant (`internal`/`invalid_phase_clock` for one that
 * `toISOString` cannot write in four-digit years) and, for an issue, a
 * generated ID or verifier that no stored credential of any kind or principal
 * holds (`internal`/`token_id_collision`).
 */

/**
 * The store port (`SqliteStateStore.accountAdministration()`). Synchronous;
 * every answer is validated here. A read that throws or answers a thenable is
 * `internal`; a write that answers a thenable (or, for `issueToken`, anything
 * at all) is `internal` past the commit point, an unknown outcome.
 */
export interface AccountTokenStore {
  /** The stored `{ kind, status }` of a principal, or null. */
  principal(id: string): unknown;
  /** `{ status }` of an `agent_token` of that agent account, or null for anything else. */
  agentToken(accountId: string, tokenId: string): unknown;
  /**
   * Whether any stored credential (any kind, any principal) holds this token
   * ID or this verifier: `true` or `false`, the check `issueToken` repeats in
   * its transaction. It is given a verifier, never the plaintext token.
   */
  tokenBound(tokenId: string, verifierHash: string): unknown;
  issueToken(input: {
    accountId: string; tokenId: string; label: string; verifierHash: string; expiresAt: string | null; at: string;
    author: { principalId: string; authenticationMethod: string };
  }): void;
  revokeToken(input: { accountId: string; tokenId: string; at: string; author: { principalId: string; authenticationMethod: string } }): unknown;
}

export interface AccountTokenOperationPorts {
  store: AccountTokenStore;
  /** A new token ID: a lowercase version-4 UUID (`randomUUID` in production). */
  id(): string;
  /** A new token secret: 64 lowercase hexadecimal digits (`randomBytes(32)` in production). */
  secret(): string;
}

/** The label of a token issued without one. */
export const ACCOUNT_TOKEN_DEFAULT_LABEL = "Agent token";
/** Longest label in UTF-16 code units after trimming, as the legacy issuers and the store bound it. */
export const ACCOUNT_TOKEN_LABEL_LENGTH = 120;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A token ID as input and in a released DTO: a lowercase UUID. */
const TOKEN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A freshly generated token ID: `randomUUID`'s lowercase version-4 form, as the store requires it. */
const NEW_TOKEN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET = /^[0-9a-f]{64}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Every principal kind the schema allows; only `agent` holds agent tokens. */
const PRINCIPAL_KINDS: readonly unknown[] = Object.freeze(["owner", "human", "agent", "worker", "installation", "operator"]);

const invalid = (reason: string) => new OperationError("invalid_request", reason);
const corrupt = (reason: string) => new OperationError("internal", reason);
const accountNotFound = () => new OperationError("not_found", "account_not_found");
const tokenNotFound = () => new OperationError("not_found", "token_not_found");

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/**
 * A write of the port past the commit point. A throw passes through unchanged
 * (the runner reports it as an unknown outcome); a thenable is absorbed and is
 * `internal`/`token_write_not_synchronous`, never a success. `issueToken`
 * answers nothing.
 */
function written<T>(value: T, nothing: boolean): T {
  if (isThenable(value)) { absorb(value); throw corrupt("token_write_not_synchronous"); }
  if (nothing && value !== undefined) throw corrupt("token_write_not_synchronous");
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
/** Retained or released data: exactly the named keys, as data properties. */
function exactObject(raw: unknown, keys: readonly string[], reason: string): Record<string, unknown> {
  const value = plainObject(raw, keys, () => corrupt(reason));
  if (Object.keys(value).length !== keys.length) throw corrupt(reason);
  return value;
}

function inputAccountId(value: unknown): AccountId {
  if (typeof value !== "string" || !ID.test(value)) throw invalid("invalid_account_id");
  return accountId(value);
}
function inputTokenId(value: unknown): string {
  if (typeof value !== "string" || !TOKEN_ID.test(value)) throw invalid("invalid_token_id");
  return value;
}
/** Absent: the default. Otherwise text without control characters or lone surrogates, 1 to 120 code units once trimmed. */
function inputLabel(value: unknown): string {
  if (value === undefined) return ACCOUNT_TOKEN_DEFAULT_LABEL;
  if (typeof value !== "string" || CONTROL.test(value) || LONE_SURROGATE.test(value)) throw invalid("invalid_token_label");
  const label = value.trim();
  if (label.length < 1 || label.length > ACCOUNT_TOKEN_LABEL_LENGTH) throw invalid("invalid_token_label");
  return label;
}
/** A canonical instant as `toISOString` writes it, and a real one; whether it is in the future is checked by the effect. */
function isInstant(value: unknown): value is string {
  if (typeof value !== "string" || !INSTANT.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
function inputExpiry(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (!isInstant(value)) throw invalid("invalid_token_expiry");
  return value;
}

/**
 * The phase clock as the canonical instant a write records, checked before the
 * commit point: a clock that is not finite, or outside the years 0000 to 9999
 * that the store's instant check accepts, is `internal`/`invalid_phase_clock`.
 */
function phaseInstant(now: number): string {
  let at: unknown;
  try { at = typeof now === "number" && Number.isFinite(now) ? new Date(now).toISOString() : undefined; } catch { at = undefined; }
  if (!isInstant(at)) throw corrupt("invalid_phase_clock");
  return at;
}

function releasedAccountId(value: unknown, reason: string): AccountId {
  if (typeof value !== "string" || !ID.test(value) || value === OPERATOR_PRINCIPAL_ID) throw corrupt(reason);
  return accountId(value);
}
const tokenOf = (tokenId: string, secret: string) => `wts_${tokenId}_${secret}`;
const verifierOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

// ---------------------------------------------------------------------------
// Released DTOs

const RECEIPT_KEYS = Object.freeze(["accountId", "tokenId", "expiresAt"] as const);
const ISSUED_KEYS = Object.freeze([...RECEIPT_KEYS, "token"] as const);
const REVOKE_KEYS = Object.freeze(["accountId", "tokenId", "changed"] as const);

/** The receipt: exactly its three fields, each valid. Retained, replayed and checked by the CLI alike. */
function receiptOf(value: unknown): AccountTokenReceipt {
  const source = exactObject(value, RECEIPT_KEYS, "invalid_token_receipt");
  const tokenId = source.tokenId, expiresAt = source.expiresAt;
  if (typeof tokenId !== "string" || !TOKEN_ID.test(tokenId) || (expiresAt !== null && !isInstant(expiresAt))) throw corrupt("invalid_token_receipt");
  return pick({ accountId: releasedAccountId(source.accountId, "invalid_token_receipt"), tokenId, expiresAt: expiresAt as string | null }, RECEIPT_KEYS);
}
/** The fresh issue: the receipt's fields and the token, which names the same token ID. */
function issuedOf(value: unknown): AccountTokenReceipt & { token: string } {
  const source = exactObject(value, ISSUED_KEYS, "invalid_token_receipt");
  const receipt = receiptOf({ accountId: source.accountId, tokenId: source.tokenId, expiresAt: source.expiresAt });
  const token = source.token;
  if (typeof token !== "string" || token.length !== 105 || !token.startsWith(`wts_${receipt.tokenId}_`) || !SECRET.test(token.slice(41))) {
    throw corrupt("invalid_token_receipt");
  }
  return pick({ ...receipt, token }, ISSUED_KEYS);
}
function revokedOf(value: unknown): AccountTokenRevokeResult {
  const source = exactObject(value, REVOKE_KEYS, "invalid_token_revocation");
  const tokenId = source.tokenId, changed = source.changed;
  if (typeof tokenId !== "string" || !TOKEN_ID.test(tokenId) || typeof changed !== "boolean") throw corrupt("invalid_token_revocation");
  return pick({ accountId: releasedAccountId(source.accountId, "invalid_token_revocation"), tokenId, changed }, REVOKE_KEYS);
}

// ---------------------------------------------------------------------------
// Definitions

const REQUIREMENT: OperationRequirement = Object.freeze({ require: installation("accounts:manage"), agents: false, freshLogin: true });
/** Never the worker listener. MCP (`M†`) is filtered to full authority by its request adapter. */
const EXCLUDED = Object.freeze(["worker"] as const);
const NO_RESOURCES = () => Object.freeze({});

interface IssueInput { accountId: AccountId; label: string; expiresAt: string | null }
interface RevokeInput { accountId: AccountId; tokenId: string }
/** The internal issue result: the receipt and, for the first response only, the token. */
type Issued = AccountTokenReceipt & { token: string };
/** `AccountTokenIssueResult` as one object type, so that `token` is an allowlisted key of the release. */
type IssueRelease = AccountTokenReceipt & { token?: string };

/** The author of a mutation (S2 attribution), verified against its stored row before the commit point. */
function verifiedAuthor(store: AccountTokenStore, scope: AdmittedCommitScope) {
  const author = trustedAuthor(scope.authority);
  verifyAuthorRow(author, port(() => store.principal(author.principalId), "principal_read_failed"));
  return { principalId: author.principalId, authenticationMethod: author.authenticationMethod };
}

/** The stored `{ kind, status }` of the named principal; `null` kind when there is none. */
function principalOf(store: AccountTokenStore, id: string): { kind: unknown; status: "active" | "revoked" } | null {
  const row = port(() => store.principal(id), "principal_read_failed");
  if (row === null) return null;
  const kind = own(row, "kind"), status = own(row, "status");
  if (!PRINCIPAL_KINDS.includes(kind) || (status !== "active" && status !== "revoked")) throw corrupt("invalid_stored_account");
  return { kind, status: status as "active" | "revoked" };
}

function issueOperation(ports: AccountTokenOperationPorts): MutationOperation<IssueInput, Issued, IssueRelease> {
  const { store } = ports;
  return {
    id: "account.token_issue", kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: REQUIREMENT,
    retain: true,
    parse(raw) {
      const input = inputObject(raw, ["accountId", "label", "expiresAt"]);
      return { accountId: inputAccountId(input.accountId), label: inputLabel(input.label), expiresAt: inputExpiry(input.expiresAt) };
    },
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(input: IssueInput, scope: AdmittedCommitScope): Issued {
        // 1. Preconditions, all in this admitted phase: the author, an active agent account, the clock, a future expiry.
        const author = verifiedAuthor(store, scope);
        const account = principalOf(store, input.accountId);
        // No principal, a worker, the installation principal, the reserved operator or a retired owner: no account.
        if (account === null || (account.kind !== "agent" && account.kind !== "human")) throw accountNotFound();
        if (account.kind === "human") throw invalid("invalid_token_recipient");
        if (account.status !== "active") throw new OperationError("conflict", "account_disabled");
        const at = phaseInstant(scope.now);
        // Against the recorded instant, as the store checks it.
        if (input.expiresAt !== null && Date.parse(input.expiresAt) <= Date.parse(at)) throw invalid("invalid_token_expiry");
        // A generated ID and secret, and a verifier: the store sees the verifier, never the token.
        const tokenId = port(() => ports.id(), "token_id_failed");
        if (typeof tokenId !== "string" || !NEW_TOKEN_ID.test(tokenId)) throw corrupt("token_id_failed");
        const secret = port(() => ports.secret(), "token_secret_failed");
        if (typeof secret !== "string" || !SECRET.test(secret)) throw corrupt("token_secret_failed");
        const token = tokenOf(tokenId, secret);
        const verifierHash = verifierOf(token);
        // Neither bound to any stored credential, the transaction's own check: exactly `false` proceeds.
        const bound = port(() => store.tokenBound(tokenId, verifierHash), "token_read_failed");
        if (bound === true) throw corrupt("token_id_collision");
        if (bound !== false) throw corrupt("token_read_failed");
        // 2. The durable `started` record, never inside the issue transaction.
        scope.commit();
        // 3. One transaction re-reads the account, revokes every active token, stores the verifier only and audits.
        written(store.issueToken({ accountId: input.accountId, tokenId, label: input.label, verifierHash, expiresAt: input.expiresAt, at, author }), true);
        return { accountId: input.accountId, tokenId, expiresAt: input.expiresAt, token };
      },
    },
    secret: {
      // Retained: the receipt only. `receiptOf` copies exactly its three fields, so the token cannot be retained.
      receipt(result: Issued): Receipt {
        const receipt = receiptOf({ accountId: own(result, "accountId"), tokenId: own(result, "tokenId"), expiresAt: own(result, "expiresAt") });
        return { accountId: receipt.accountId, tokenId: receipt.tokenId, expiresAt: receipt.expiresAt };
      },
      // A replay: the receipt alone, no `token` key and no claim about the token's current state.
      projectReceipt: (receipt: Receipt): IssueRelease => receiptOf(receipt),
    },
    publicKeys: ISSUED_KEYS,
    // The first response, once: the token is delivered with its receipt.
    project: issuedOf,
  };
}

function revokeOperation(ports: AccountTokenOperationPorts): MutationOperation<RevokeInput, AccountTokenRevokeResult, AccountTokenRevokeResult> {
  const { store } = ports;
  return {
    id: "account.token_revoke", kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: REQUIREMENT,
    retain: true,
    parse(raw) {
      const input = inputObject(raw, ["accountId", "tokenId"]);
      return { accountId: inputAccountId(input.accountId), tokenId: inputTokenId(input.tokenId) };
    },
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(input: RevokeInput, scope: AdmittedCommitScope): AccountTokenRevokeResult {
        // 1. Preconditions: the author and a known agent token of that agent account, active or disabled.
        const author = verifiedAuthor(store, scope);
        const account = principalOf(store, input.accountId);
        if (account === null || account.kind !== "agent") throw tokenNotFound();
        const stored = port(() => store.agentToken(input.accountId, input.tokenId), "token_read_failed");
        if (stored === null) throw tokenNotFound();
        const status = exactObject(stored, ["status"], "invalid_stored_token").status;
        if (status !== "active" && status !== "revoked") throw corrupt("invalid_stored_token");
        const at = phaseInstant(scope.now);
        // 2. The durable `started` record, never inside the revoke transaction.
        scope.commit();
        // 3. One transaction re-reads the token, revokes it (an already revoked one is a no-op) and audits.
        const outcome = written(store.revokeToken({ accountId: input.accountId, tokenId: input.tokenId, at, author }), false);
        const changed = own(outcome, "changed");
        // Nothing else could write in between: the outcome must agree with what this phase read.
        if (typeof changed !== "boolean" || changed !== (status === "active")) throw corrupt("invalid_revoke_outcome");
        return { accountId: input.accountId, tokenId: input.tokenId, changed };
      },
    },
    publicKeys: REVOKE_KEYS,
    project: revokedOf,
  };
}

/** The two token operation IDs, sorted. */
export const TOKEN_OPERATION_IDS = Object.freeze(["account.token_issue", "account.token_revoke"] as const);
export type TokenOperationId = typeof TOKEN_OPERATION_IDS[number];

/** Strict validators of each released DTO, the same ones the projections apply. */
const RELEASED: Readonly<Record<TokenOperationId, (value: unknown) => object>> = Object.freeze({
  // The first response carries the token; a replay is the receipt alone.
  "account.token_issue": (value: unknown): AccountTokenIssueResult =>
    typeof value === "object" && value !== null && Object.prototype.hasOwnProperty.call(value, "token") ? issuedOf(value) : receiptOf(value),
  "account.token_revoke": (value: unknown) => revokedOf(value),
});

/**
 * Whether `value` is exactly a DTO that `operationId` releases: every field
 * the contract names and nothing else, each one valid, as its projection would
 * write it. For `account.token_issue` that is the first response (with the
 * token) or a replay (the receipt, without a `token` key). For a client of the
 * private socket (the CLI), which must neither echo nor accept a reply the
 * operation could not have released.
 */
export function isReleasedTokenResult(operationId: string, value: unknown): boolean {
  const validate = Object.prototype.hasOwnProperty.call(RELEASED, operationId) ? RELEASED[operationId as TokenOperationId] : undefined;
  if (!validate) return false;
  try { return canonicalJson(validate(value)) === canonicalJson(value); } catch { return false; }
}

/**
 * Whether `value` is a label that `account.token_issue` accepts: absent (the
 * default) or text that its parse admits, by the same static check. No
 * released DTO echoes the label, so a client of the private socket (the CLI)
 * checks it here: a request the parse refuses cannot have been answered.
 */
export function isAccountTokenLabel(value: unknown): boolean {
  try { inputLabel(value); return true; } catch { return false; }
}

/** The two frozen definitions over bootstrap's ports. */
export function createAccountTokenOperations(ports: AccountTokenOperationPorts) {
  const store = ports?.store;
  if (typeof ports?.id !== "function" || typeof ports?.secret !== "function" || !store
    || ["principal", "agentToken", "tokenBound", "issueToken", "revokeToken"].some(name => typeof (store as unknown as Record<string, unknown>)[name] !== "function")) {
    throw new TypeError("Invalid account token operation ports.");
  }
  return Object.freeze({
    issue: Object.freeze(issueOperation(ports)),
    revoke: Object.freeze(revokeOperation(ports)),
  });
}

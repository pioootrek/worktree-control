import { canonicalInstant } from "../modules/authentication";
import { OperationError, type CoordinationKind, type CoordinationRow, type CredentialVerifier, type PresentedCredentials } from "../modules/operations";
import type { AuthenticationMode } from "../../shared/contracts/operations";

/**
 * Bootstrap helpers of the coordination runtime (D1c-2): the unix operator's
 * binding header value, the initialize decision of a budget ticket as a
 * refusal, and the two revocation callbacks the shared coordination budget
 * asks before it reclaims slots. `buildOperationsRuntime` composes them; this
 * file opens nothing and keeps no state.
 */

/** Longest `Coordination-Operator` value: 64 hex, a mode and a safe integer, with two dots. */
export const OPERATOR_BINDING_LIMIT = 128;
/** Upper bound of the retry guidance a refused initialize carries, in seconds. */
export const COORDINATION_RETRY_AFTER_LIMIT = 3600;

const HEX64 = /^[0-9a-f]{64}$/;
const MODES: readonly string[] = Object.freeze(["open", "token", "better-auth"]);

function thenable(value: unknown): boolean {
  try {
    return (typeof value === "object" || typeof value === "function") && value !== null && typeof (value as { then?: unknown }).then === "function";
  } catch { return true; }
}
function absorb(value: unknown): void {
  try { Promise.resolve(value).then(undefined, () => undefined); } catch { /* nothing to absorb */ }
}

/** One synchronous port answer: a throw or a thenable (absorbed) is no answer. */
function answer(call: () => unknown): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  let value: unknown;
  try { value = call(); } catch { return { ok: false }; }
  if (thenable(value)) { absorb(value); return { ok: false }; }
  return { ok: true, value };
}

/** An own data property's value; never an accessor, never anything inherited. Never throws. */
function field(source: unknown, key: string): unknown {
  try {
    if (typeof source !== "object" || source === null) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The unix operator's binding as the `Coordination-Operator` header carries
 * it: the security checkpoint's installation ID, the active mode and the
 * decimal authentication-policy generation, separated by dots. Read from the
 * store's own policy answer inside the same admission as the session. It is
 * a fact the client repeats, never authority. Throws `TypeError` for a
 * malformed policy answer or mode.
 */
export function operatorBindingOf(policy: unknown, mode: AuthenticationMode): string {
  const installationId = field(policy, "installationId"), policyGeneration = field(policy, "policyGeneration");
  if (typeof installationId !== "string" || !HEX64.test(installationId) || !Number.isSafeInteger(policyGeneration) || (policyGeneration as number) < 0
    || !MODES.includes(mode)) {
    throw new TypeError("Malformed coordination policy.");
  }
  return `${installationId}.${mode}.${policyGeneration as number}`;
}

/** `wcs_<lowercase UUID v4>_<64 lowercase hex>`, the coordination secret grammar; its length also refuses a final newline. */
const SECRET = /^wcs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_[0-9a-f]{64}$/;
const SECRET_LENGTH = 105;

/** Own data values of a plain record whose own keys are exactly `keys`; `undefined` otherwise. Never throws. */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return undefined;
    const own = Reflect.ownKeys(value);
    if (own.length !== keys.length || !own.every(key => typeof key === "string" && keys.includes(key))) return undefined;
    const record: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor)) return undefined;
      record[key] = descriptor.value;
    }
    return record;
  } catch {
    return undefined;
  }
}

/**
 * The kind of a coordination presentation that the listener boundary's own
 * parser will accept beside `presented`'s bearers, or `undefined`. The same
 * grammar as the boundary: exactly `{ kind: "open" }`, or exactly
 * `{ kind: "active" | "close", secret }` with a secret in the session
 * grammar; no bearer may repeat the secret or carry another coordination
 * secret, and an unreadable bearer refuses. The runtime checks this before
 * it stages a provider session, so a presentation the boundary would refuse
 * before `verify` never leaves a staged handle behind. The boundary still
 * parses the presentation itself.
 */
export function presentationKind(value: unknown, presented: PresentedCredentials): CoordinationKind | undefined {
  let others: unknown[];
  try { others = presented.bearers.map(bearer => bearer.secret); } catch { return undefined; }
  const coordinationSecret = (other: unknown) => typeof other === "string" && other.startsWith("wcs_");
  const open = exactRecord(value, ["kind"]);
  if (open) return open.kind === "open" && !others.some(coordinationSecret) ? "open" : undefined;
  const bound = exactRecord(value, ["kind", "secret"]);
  if (!bound || (bound.kind !== "active" && bound.kind !== "close")) return undefined;
  const secret = bound.secret;
  if (typeof secret !== "string" || secret.length !== SECRET_LENGTH || !SECRET.test(secret)) return undefined;
  if (others.some(other => other === secret || coordinationSecret(other))) return undefined;
  return bound.kind;
}

/** Retry guidance as a bounded whole number of seconds, at least one; `undefined` for anything that is not a finite number. */
export function retryAfterSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(COORDINATION_RETRY_AFTER_LIMIT, Math.max(1, Math.ceil(value)));
}

/**
 * A budget ticket's initialize decision as a refusal, or `null` when it is
 * exactly `{ allowed: true }`. `rate` is `busy`/`coordination_initialize_rate`,
 * `global` and `credential` are `busy`/`coordination_capacity`, each with its
 * bounded retry guidance. Anything malformed refuses as
 * `internal`/`coordination_budget_failed`: a decision that cannot be read
 * never admits.
 */
export function initializeRefusal(decision: unknown): { readonly error: OperationError; readonly retryAfterSeconds?: number } | null {
  const allowed = field(decision, "allowed");
  if (allowed === true) return null;
  if (allowed !== false) return { error: new OperationError("internal", "coordination_budget_failed") };
  const scope = field(decision, "scope");
  if (scope !== "global" && scope !== "credential" && scope !== "rate") return { error: new OperationError("internal", "coordination_budget_failed") };
  const error = new OperationError("busy", scope === "rate" ? "coordination_initialize_rate" : "coordination_capacity");
  const retry = retryAfterSeconds(field(decision, "retryAfterSeconds"));
  return retry === undefined ? { error } : { error, retryAfterSeconds: retry };
}

// ---------------------------------------------------------------------------
// Revocation.

/** The machine credential reader's answer, read structurally (`StoredMachineCredential`). */
interface MachineCredentialReader { credential(id: string): unknown }
/**
 * The reader's own credential ID grammar. It answers `null` for any other
 * string without a lookup, so that `null` proves nothing about such an ID:
 * it is never looked up and never revoked.
 */
const MACHINE_CREDENTIAL_ID = /^[0-9a-f-]{36}$/;
/** The provider storage's committed-session read (`currentSession`). */
interface ProviderSessionReader { currentSession(providerId: string, sessionId: string): unknown }

export interface CoordinationRevocationOptions {
  /** The store's machine credential reader, taken on first use so a providerless or fake store is not touched at composition. */
  credentials: () => MachineCredentialReader;
  /** The agent token verifier, for the recomputed generation of a credential whose stored facts still authorize. */
  agent: Pick<CredentialVerifier, "current"> | null;
  /** The provider session authority's reader; `null` when no provider is configured. */
  provider: { readonly providerId: string; readonly reader: ProviderSessionReader } | null;
  /**
   * Whether the provider may answer for its sessions now, evaluated inside
   * the caller's admission. Only a synchronous `true` lets a provider read
   * start; without it nothing is read and nothing is revoked.
   */
  providerEligible: () => boolean;
  now: () => number;
}

export interface CoordinationRevocation {
  /** Whether a stored row's credential is proven permanently invalid. */
  revoked(row: CoordinationRow): boolean;
  /**
   * Whether a legacy MCP session's machine credential, verified for the
   * machine principal `principalId`, is proven permanently invalid. The
   * principal is the verified one, not the budget owner: a scoped credential
   * in token mode is checked here although it counts against the
   * installation. `null` (the pre-mode secret, an installation token or the
   * open mode's anonymous identity, none a machine credential) is never read
   * and never revoked here.
   */
  legacyRevoked(principalId: string | null, credentialId: string): boolean;
}

/**
 * The budget's revocation callbacks. Both are synchronous and run inside the
 * caller's core admission; both read persisted state themselves and never
 * rely on a verifier's `null`, which also means unavailable or malformed.
 *
 * They answer `true` only for a proven permanent end of the credential:
 *
 * - a machine credential (an agent token; for legacy sessions any machine
 *   credential) whose committed read answers no row (deleted credential or
 *   principal), a revoked credential, a disabled principal, an expiry at or
 *   before the clock, a credential now owned by another principal, or, for
 *   an agent token whose stored facts still authorize, a recomputed
 *   generation other than the row's (a same-ID replacement);
 * - a provider session, read only while the provider is eligible, whose
 *   committed read answers no state (removed session or disabled account:
 *   the projection selects active humans only), another principal, or a
 *   native expiry or authentication deadline at or before the clock.
 *
 * Everything else is `false`: installation, anonymous and unix operator
 * rows (policy saves already delete those), close receipts, a throw, a
 * thenable, a malformed row, credential ID or answer, an unreadable clock
 * and an ineligible provider. A transient failure therefore never frees a
 * slot; the row keeps it until its own deadline.
 */
export function createCoordinationRevocation(options: CoordinationRevocationOptions): CoordinationRevocation {
  const { credentials, agent, provider, providerEligible, now } = options;
  let reader: MachineCredentialReader | undefined;

  const clock = (): number | null => {
    const read = answer(now);
    return read.ok && typeof read.value === "number" && Number.isFinite(read.value) ? read.value : null;
  };

  const machineRevoked = (principalId: string, credentialId: string, agentGeneration: number | null): boolean => {
    if (!MACHINE_CREDENTIAL_ID.test(credentialId)) return false;
    const at = clock();
    if (at === null) return false;
    if (!reader) {
      const taken = answer(credentials);
      const candidate = taken.ok ? taken.value as MachineCredentialReader | null : null;
      if (typeof candidate !== "object" || candidate === null || typeof candidate.credential !== "function") return false;
      reader = candidate;
    }
    const source = reader;
    const read = answer(() => source.credential(credentialId));
    if (!read.ok) return false;
    // A committed read without a row: the credential, or the principal it joins, is gone.
    if (read.value === null) return true;
    const record = read.value;
    if (typeof record !== "object") return false;
    const id = field(record, "id"), ownerId = field(record, "principalId"), kind = field(record, "kind");
    const status = field(record, "status"), revokedAt = field(record, "revokedAt"), expiresAt = field(record, "expiresAt");
    const principal = field(record, "principal");
    const principalRowId = field(principal, "id"), principalStatus = field(principal, "status");
    if (id !== credentialId || typeof ownerId !== "string" || principalRowId !== ownerId) return false;
    if ((status !== "active" && status !== "revoked") || (principalStatus !== "active" && principalStatus !== "revoked")) return false;
    if (revokedAt !== null && typeof revokedAt !== "string") return false;
    if (expiresAt !== null && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)))) return false;
    if (agentGeneration !== null && kind !== "agent_token") return false;
    if (ownerId !== principalId) return true;
    if (status === "revoked" || revokedAt !== null || principalStatus === "revoked") return true;
    if (expiresAt !== null && Date.parse(expiresAt) <= at) return true;
    if (agentGeneration !== null && agent) {
      const current = answer(() => agent.current({ path: "agent_token", credentialId, generation: agentGeneration }));
      const generation = current.ok ? field(field(current.value, "identity"), "generation") : undefined;
      if (Number.isSafeInteger(generation) && generation !== agentGeneration) return true;
    }
    return false;
  };

  const providerRevoked = (accountId: string, sessionId: string): boolean => {
    if (!provider) return false;
    const eligible = answer(providerEligible);
    if (!eligible.ok || eligible.value !== true) return false;
    const at = clock();
    if (at === null) return false;
    const read = answer(() => provider.reader.currentSession(provider.providerId, sessionId));
    if (!read.ok) return false;
    if (read.value === null) return true;
    const state = read.value;
    if (typeof state !== "object") return false;
    const principalId = field(state, "principalId"), expiresAt = field(state, "expiresAt");
    const deadline = field(field(state, "evidence"), "originalDeadline");
    if (typeof principalId === "string" && principalId.length > 0 && principalId !== accountId) return true;
    if (canonicalInstant(expiresAt) && Date.parse(expiresAt) <= at) return true;
    if (canonicalInstant(deadline) && Date.parse(deadline) <= at) return true;
    return false;
  };

  return Object.freeze({
    revoked(row: CoordinationRow): boolean {
      try {
        if (field(row, "closedAt") !== null) return false;
        const path = field(row, "path"), accountId = field(row, "accountId"), credentialId = field(row, "credentialId");
        if (typeof accountId !== "string" || accountId.length === 0 || typeof credentialId !== "string" || credentialId.length === 0) return false;
        if (path === "agent_token") {
          const generation = field(row, "credentialGeneration");
          if (!Number.isSafeInteger(generation)) return false;
          return machineRevoked(accountId, credentialId, generation as number);
        }
        if (path === "provider_session") return providerRevoked(accountId, credentialId);
        return false;
      } catch {
        return false;
      }
    },
    legacyRevoked(principalId: string | null, credentialId: string): boolean {
      try {
        // The installation's and the anonymous legacy identities hold no machine credential; policy saves end them.
        if (principalId === null) return false;
        if (typeof principalId !== "string" || principalId.length === 0 || typeof credentialId !== "string" || credentialId.length === 0) return false;
        return machineRevoked(principalId, credentialId, null);
      } catch {
        return false;
      }
    },
  });
}

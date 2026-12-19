import { authenticationModes, type AuthenticationMode } from "@/shared/contracts/operations";
import type { AcceptedPath } from "./acceptance";

/**
 * The accepted credential paths a coordination session can be bound to. The
 * two operator paths present no credential: the online unix operator binds
 * through `local_operator`, and an offline context never holds a session.
 */
export type CredentialBindingPath = Extract<AcceptedPath, "anonymous_installation" | "installation_token" | "provider_session" | "agent_token">;
const credentialBindingPaths: readonly string[] = Object.freeze(["anonymous_installation", "installation_token", "provider_session", "agent_token"]);

/**
 * The server-resolved authority a coordination session was opened under
 * (D1c-1). A credential binding names the original accepted path, credential
 * ID and credential generation. A local-operator binding names the
 * installation of the security checkpoint, the operator over the private
 * unix listener, the active authentication mode and the installation's
 * authentication-policy generation. Neither branch is a wildcard: equality
 * compares every field of the same branch, and the two branches never match.
 */
export type CoordinationBinding =
  | {
    readonly kind: "credential";
    readonly path: CredentialBindingPath;
    readonly credentialId: string;
    readonly generation: number;
  }
  | {
    readonly kind: "local_operator";
    readonly installationId: string;
    readonly actor: "operator";
    readonly via: "unix";
    readonly mode: AuthenticationMode;
    readonly policyGeneration: number;
  };

/** Server-issued coordination session (MCP session, bounded browser or CLI session). Never caller-supplied. */
export type CoordinationSessionRef = {
  readonly id: string;
  readonly generation: number;
  readonly binding: CoordinationBinding;
};

const SESSION_KEYS = Object.freeze(["binding", "generation", "id"]);
const CREDENTIAL_KEYS = Object.freeze(["credentialId", "generation", "kind", "path"]);
const LOCAL_OPERATOR_KEYS = Object.freeze(["actor", "installationId", "kind", "mode", "policyGeneration", "via"]);

const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
/**
 * A credential or authentication-policy generation: a non-negative safe
 * integer. Zero is valid, as the verifier or the policy answers it.
 */
const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
/**
 * A session generation: a positive safe integer. It starts at one and stays
 * fixed for that session, so zero is malformed on both binding branches,
 * whether or not a store read the reference.
 */
const isSessionGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 1;
/** The installation ID of the security checkpoint: 64 lowercase hexadecimal characters. */
const isInstallationId = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/**
 * The own data properties of a plain record when its keys are exactly
 * `keys`; `undefined` otherwise. Accessors, inherited fields, symbols, extra
 * keys (a legacy `credentialId` beside the binding included) and missing keys
 * are malformed. Each value is read once, from its descriptor.
 */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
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
}

function readBinding(value: unknown): CoordinationBinding | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const kindDescriptor = Object.getOwnPropertyDescriptor(value, "kind");
  const kind: unknown = kindDescriptor && "value" in kindDescriptor ? kindDescriptor.value : undefined;
  if (kind === "credential") {
    const source = exactRecord(value, CREDENTIAL_KEYS);
    if (!source) return undefined;
    const { path, credentialId, generation } = source;
    if (typeof path !== "string" || !credentialBindingPaths.includes(path) || !isText(credentialId) || !isGeneration(generation)) return undefined;
    return Object.freeze({ kind, path: path as CredentialBindingPath, credentialId, generation });
  }
  if (kind === "local_operator") {
    const source = exactRecord(value, LOCAL_OPERATOR_KEYS);
    if (!source) return undefined;
    const { installationId, actor, via, mode, policyGeneration } = source;
    if (!isInstallationId(installationId) || actor !== "operator" || via !== "unix"
      || !(authenticationModes as readonly unknown[]).includes(mode) || !isGeneration(policyGeneration)) return undefined;
    return Object.freeze({ kind, installationId, actor, via, mode: mode as AuthenticationMode, policyGeneration });
  }
  return undefined;
}

/**
 * A fresh, deeply frozen copy of a binding; `undefined` when malformed. Never
 * throws: a throwing proxy or getter is malformed. There is no legacy shape.
 */
export function copyBinding(value: unknown): CoordinationBinding | undefined {
  try { return readBinding(value); } catch { return undefined; }
}

/**
 * A fresh, deeply frozen copy of a session reference: `null` for an explicit
 * `null`, `undefined` for anything malformed (an absent value, the legacy
 * `{ id, generation, credentialId }` shape, a session generation below one
 * and extra fields included). Never throws.
 */
export function copySession(value: unknown): CoordinationSessionRef | null | undefined {
  if (value === null) return null;
  try {
    const source = exactRecord(value, SESSION_KEYS);
    if (!source) return undefined;
    const { id, generation } = source;
    const binding = readBinding(source.binding);
    if (!isText(id) || !isSessionGeneration(generation) || !binding) return undefined;
    return Object.freeze({ id, generation, binding });
  } catch {
    return undefined;
  }
}

/**
 * Whether two bindings are the same authority: the same branch and every
 * field equal. A malformed binding equals nothing, itself included.
 */
export function sameBinding(left: CoordinationBinding, right: CoordinationBinding): boolean {
  const a = copyBinding(left), b = copyBinding(right);
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "credential" && b.kind === "credential") {
    return a.path === b.path && a.credentialId === b.credentialId && a.generation === b.generation;
  }
  if (a.kind === "local_operator" && b.kind === "local_operator") {
    return a.installationId === b.installationId && a.actor === b.actor && a.via === b.via
      && a.mode === b.mode && a.policyGeneration === b.policyGeneration;
  }
  return false;
}

/**
 * Whether two session references name the same session: ID, session
 * generation and the complete binding. `null` equals only `null`; a malformed
 * reference equals nothing, an identical one included, so two forged
 * zero-generation references never share an owner. Ownership checks must
 * also reject a missing session themselves: two absent sessions are never a
 * shared owner.
 */
export function sameSession(left: CoordinationSessionRef | null, right: CoordinationSessionRef | null): boolean {
  if (left === null || right === null) return left === right;
  const a = copySession(left), b = copySession(right);
  if (!a || !b) return false;
  return a.id === b.id && a.generation === b.generation && sameBinding(a.binding, b.binding);
}

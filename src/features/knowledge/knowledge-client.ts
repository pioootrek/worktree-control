import type { KnowledgeFailure, KnowledgeInput, KnowledgeOperation } from "@/shared/contracts/knowledge";
import type { BrowserSession } from "@/shared/contracts/authentication";
import { describeSession, ProjectReadError, type ProjectReadCredential, type SessionDescription } from "@/features/projects/project-reads-client";

export class KnowledgeClientError extends Error {
  constructor(readonly failure: KnowledgeFailure, readonly status: number) { super(failure.error); }
}

/**
 * Sentinel selecting the closed account-session transport: the HttpOnly
 * session cookie is the sole credential, so requests carry no Authorization
 * header at all (cookie plus bearer is a 401 by contract) and no secret is
 * ever stored in the browser. Only knowledge routes that accept the cookie
 * are reachable this way; unconverted routes keep their token-only denial.
 */
export const ACCOUNT_SESSION = "__account_session__";

export interface AccountKnowledgeSession {
  readonly transport: typeof ACCOUNT_SESSION;
  sessionLost(signal?: AbortSignal): void;
}
export type KnowledgeCredential = string | AccountKnowledgeSession;

/** A capability owned by one mounted account session, never a global listener. */
export function createAccountKnowledgeSession(onSessionLost: () => void) {
  let active = false;
  let reported = false;
  const credential: AccountKnowledgeSession = {
    transport: ACCOUNT_SESSION,
    sessionLost(signal) {
      if (!active || reported || signal?.aborted) return;
      reported = true;
      onSessionLost();
    },
  };
  return { credential, activate() { active = true; return () => { active = false; }; } };
}

const accountMode = (token: KnowledgeCredential) => typeof token !== "string" || token === ACCOUNT_SESSION;
const sessionLost = (token: KnowledgeCredential, signal?: AbortSignal) => {
  if (typeof token !== "string") token.sessionLost(signal);
};

export async function knowledgeRequest<T, K extends KnowledgeOperation = KnowledgeOperation>(token: KnowledgeCredential, operation: K, input: KnowledgeInput<K>, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/knowledge", {
    method: "POST", cache: "no-store",
    ...(accountMode(token) ? { credentials: "same-origin" as const } : {}),
    headers: {
      "Content-Type": "application/json",
      ...(accountMode(token) ? {} : { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ operation, input }), signal,
  });
  // HTTP status is authoritative even if an expired-session answer has no JSON body.
  if (response.status === 401) sessionLost(token, signal);
  const value = await response.json();
  if (!response.ok) throw new KnowledgeClientError(value, response.status);
  return value as T;
}

/** Who mounted the Knowledge view: the account dashboard, or the installation dashboard's open, installation or separate scoped credential. */
export type KnowledgeAccess = "installation" | "open" | "scoped" | "account";

/**
 * The actor the Knowledge view renders for. `principal.id` keys drafts, search
 * state and remounts: the account ID, or `installation` for the installation
 * actor. `installationAuthority` is true only when `session.describe` reports
 * full authority; it enables controls the controller still authorizes on every
 * request, and no permission list of the description is read for anything.
 */
export interface KnowledgeIdentity { principal: { id: string; kind: string }; installationAuthority: boolean }

const accessDenied = (status: number) => new KnowledgeClientError({ code: "invalid_credential", error: "Knowledge access denied." }, status);
const identityUnavailable = (status: number) => new KnowledgeClientError({ code: "load_failed", error: "Could not load knowledge identity." }, status);

/** The one shared-read credential for a non-account view; the project reads client refuses a bearer outside its kind's grammar before sending it. */
function describedCredential(token: string, access: Exclude<KnowledgeAccess, "account">): ProjectReadCredential {
  if (access === "open") return { kind: "open" };
  // A separate Knowledge credential is an agent token; the controller accepts one on the API listener only in account mode.
  return access === "installation" ? { kind: "installation", token } : { kind: "agent", token };
}

function describedIdentity(description: SessionDescription): KnowledgeIdentity {
  return {
    principal: { id: description.actor.accountId ?? "installation", kind: description.actor.kind },
    installationAuthority: description.fullAuthority === true,
  };
}

/** A refusal is an access error; a local refusal to send is one too. Anything untrustworthy is a load failure, never an identity. */
function describeFailure(error: unknown): unknown {
  if (!(error instanceof ProjectReadError)) return error;
  if (error.status === 401 || error.status === 403) return accessDenied(error.status);
  if (error.status === 0 && error.reason === "invalid_credential") return accessDenied(401);
  return identityUnavailable(error.status);
}

/**
 * The Knowledge actor. The account view keeps the provider session probe, so
 * an expired session reaches its owning callback; every other view reads
 * `session.describe` with exactly the credential its access names, and never
 * falls back to another credential, route or mode.
 */
export async function knowledgeIdentity(token: KnowledgeCredential, access: KnowledgeAccess, signal?: AbortSignal): Promise<KnowledgeIdentity> {
  if (access === "account") {
    if (!accountMode(token)) throw accessDenied(401);
    const response = await fetch("/api/auth/get-session", { credentials: "same-origin", cache: "no-store", signal });
    if (response.status === 401) sessionLost(token, signal);
    const session = await response.json().catch(() => null) as BrowserSession | null;
    if (!response.ok || !session?.authenticated) {
      if (response.ok) sessionLost(token, signal);
      throw new KnowledgeClientError({ code: "invalid_credential", error: "Knowledge access denied." }, response.ok ? 401 : response.status);
    }
    if (typeof session.principal?.id !== "string" || !session.principal.id) throw identityUnavailable(0);
    return { principal: { id: session.principal.id, kind: session.principal.kind }, installationAuthority: false };
  }
  // The account sentinel is never a bearer.
  if (typeof token !== "string" || accountMode(token)) throw accessDenied(401);
  try {
    return describedIdentity(await describeSession(describedCredential(token, access), signal));
  } catch (error) {
    throw describeFailure(error);
  }
}

export function isKnowledgeAccessError(error: unknown): boolean {
  return error instanceof KnowledgeClientError && (error.status === 401 || error.status === 403);
}

export function isKnowledgeSessionLoss(error: unknown): boolean {
  return error instanceof KnowledgeClientError && error.status === 401;
}

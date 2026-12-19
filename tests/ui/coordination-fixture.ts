import { randomBytes, randomUUID } from "node:crypto";

import type { Page, Request, Route } from "@playwright/test";

/**
 * Coordination sessions as the controller presents them to a dashboard tab
 * (D1c-2), for the static-export fixtures. One instance is the controller's
 * session store; two tabs of one test share it. It runs in Node and never in
 * the page.
 *
 * - `coordination.open`, `.renew` and `.close` take exactly `{}` under
 *   `/api/operations/` with the tab's ordinary credential. Open refuses a
 *   `Coordination-Session` header; renew and close require it. A fresh open
 *   answers `{sessionId, secret, expiresAt}`, renew `{sessionId, expiresAt}`,
 *   close `{sessionId, closedAt}` (canonical `.sssZ` instants).
 * - Each secret is `wcs_<lowercase UUID v4>_<64 lowercase hex>`, random and
 *   bound to the one credential identity that opened it: a bearer, the open
 *   installation or one cookie session. The same secret under any other
 *   credential is `invalid_coordination_session`, so a fixture never grants
 *   a tab privilege it did not open.
 * - A project read may be unbound; a presented handle is admitted only when
 *   it is live and bound to the same credential. An expired handle is refused
 *   once as `coordination_session_not_live` and then forgotten, so a later
 *   presentation is `invalid_coordination_session`; a closed one is
 *   `coordination_session_not_live` for everything but a repeat close.
 *
 * Lifecycle calls (`calls`) and read presentations (`reads`) are recorded
 * apart from each host fixture's read log, so the D3-1e read assertions keep
 * their exact sequences.
 */

/** The only tab storage the binding may add (sessionStorage; never localStorage). */
export const COORDINATION_STORAGE_KEY = "worktree-control.coordination.v1";
export const COORDINATION_OPERATIONS = ["coordination.open", "coordination.renew", "coordination.close"] as const;
export type CoordinationOperation = typeof COORDINATION_OPERATIONS[number];
export const isCoordinationOperation = (operation: string): operation is CoordinationOperation =>
  (COORDINATION_OPERATIONS as readonly string[]).includes(operation);

/** `wcs_<lowercase UUID v4>_<64 lowercase hex>`, the grammar `coordination.open` issues. */
export const COORDINATION_SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
/** A canonical UTC instant as the controller writes it. */
export const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The header name as the page sends it; Playwright reports request headers in lower case. */
export const COORDINATION_HEADER = "coordination-session";

/** First-use deadline of a fresh session and the renewed idle deadline (proposed TTLs). */
const FIRST_USE_MS = 120_000;
const IDLE_MS = 60 * 60_000;

export interface OperationAnswer { status: number; json: unknown; headers?: Record<string, string> }
/** What the host fixture concluded about the request's credential before coordination. */
export type CoordinationCredential = { identity: string } | { refusal: OperationAnswer };

/** One lifecycle request as the store received it. */
export interface CoordinationLifecycleCall {
  operation: CoordinationOperation;
  /** The credential identity, or null when the host refused the credential. */
  identity: string | null;
  /** The raw `Coordination-Session` header, or null when absent. */
  session: string | null;
  authorization: string | null;
  cookie: string | null;
  productToken: string | null;
  idempotencyKey: string | null;
  contentType: string | null;
  body: unknown;
  /** The answer's status; null while held or after an abort. */
  status: number | null;
  /** The refusal reason; null on success or while held. */
  reason: string | null;
  /** The session the call created or addressed, when the store resolved one. */
  sessionId: string | null;
}

/** One project read's presentation as it arrived. */
export interface CoordinationReadCall {
  operation: string;
  identity: string | null;
  /** The raw `Coordination-Session` header, or null for an unbound read. */
  session: string | null;
  body: unknown;
  /** `bound` or `unbound` when admitted, `credential` when the host refused first, otherwise the refusal reason. */
  outcome: string;
}

export interface CoordinationSession {
  sessionId: string;
  secret: string;
  identity: string;
  state: "live" | "expired" | "closed";
  expiresAt: string;
  closedAt: string | null;
  renewals: number;
}

type Held = { operation: CoordinationOperation; route: Route; call: CoordinationLifecycleCall; settle: () => OperationAnswer };

export interface CoordinationFixture {
  /** Every session the store issued, in order; an expired session is removed once a presentation observed it. */
  sessions: CoordinationSession[];
  calls: CoordinationLifecycleCall[];
  reads: CoordinationReadCall[];
  /** Live sessions the store admits in total; a further open is `busy`/`coordination_capacity`. */
  capacity: number;
  /** Lifecycle operations recorded and held unanswered until `releaseHeld`. */
  holds: Set<CoordinationOperation>;
  /** Called with each read before its admission, e.g. to expire the session it presents. */
  beforeRead: ((read: CoordinationReadCall) => void) | null;
  /** The session a secret names, whatever its state. */
  bySecret(secret: string | null | undefined): CoordinationSession | undefined;
  /** Marks a session past its deadline; the next presentation observes and removes it. */
  expire(sessionId: string): void;
  /** Removes a session's row, as a credential revocation's invalidation does. */
  forget(sessionId: string): void;
  /** The lifecycle calls of one operation. */
  lifecycle(operation: CoordinationOperation): CoordinationLifecycleCall[];
  /** Answers one lifecycle request; the host has already checked the method and credential. */
  answer(route: Route, operation: CoordinationOperation, credential: CoordinationCredential): Promise<void>;
  /** Records one project read and refuses its presentation, or returns null to admit it. */
  admit(request: Request, operation: string, credential: CoordinationCredential): OperationAnswer | null;
  /**
   * Settles held lifecycle requests of `operation` (all when omitted): `"answer"` computes the
   * store's answer now, `"abort"` drops the connection, an explicit answer is sent as is.
   */
  releaseHeld(operation?: CoordinationOperation, outcome?: "answer" | "abort" | OperationAnswer): Promise<void>;
}

export const operationRefusal = (category: string, status: number, reason: string, retry: string, effect: string | null = null): OperationAnswer =>
  ({ status, json: { error: { category, status, reason, retry, effect } } });
const unauthenticated = (reason: string) => operationRefusal("unauthenticated", 401, reason, "reauthenticate");
const invalidRequest = (reason = "invalid_input") => operationRefusal("invalid_request", 400, reason, "none");
const isEmptyObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;

/** A fresh secret in the controller's grammar: a random v4 UUID and 32 random bytes. */
export function coordinationSecret(sessionId = randomUUID()): string {
  return `wcs_${sessionId}_${randomBytes(32).toString("hex")}`;
}

/** The credential identity of an installation request: the open installation, or one bearer. */
export const installationIdentity = (authorization: string | undefined): string => authorization === undefined ? "open" : `bearer:${authorization.slice("Bearer ".length)}`;

export function createCoordination(): CoordinationFixture {
  const held: Held[] = [];
  const replays = new Map<string, string>();
  const parseBody = (request: Request): unknown => {
    try { return request.postDataJSON(); } catch { return request.postData(); }
  };
  const headerOf = (request: Request, name: string) => request.headers()[name] ?? null;
  const usable = (session: CoordinationSession | undefined, identity: string) => session !== undefined && session.identity === identity;

  /** The refusal of a presented secret for `kind`, or the session it names; an observed expiry removes the row. */
  const resolve = (secret: string, identity: string, kind: "active" | "close"): CoordinationSession | OperationAnswer => {
    if (!COORDINATION_SECRET.test(secret)) return unauthenticated("invalid_coordination_presentation");
    const session = fixture.bySecret(secret);
    if (!session || !usable(session, identity)) return unauthenticated("invalid_coordination_session");
    if (session.state === "expired") {
      fixture.sessions.splice(fixture.sessions.indexOf(session), 1);
      return unauthenticated("coordination_session_not_live");
    }
    if (session.state === "closed" && kind !== "close") return unauthenticated("coordination_session_not_live");
    return session;
  };

  const settleLifecycle = (operation: CoordinationOperation, call: CoordinationLifecycleCall, credential: CoordinationCredential): OperationAnswer => {
    if ("refusal" in credential) return credential.refusal;
    const { identity } = credential;
    if (operation === "coordination.open") {
      if (call.session !== null) return unauthenticated("invalid_coordination_presentation");
    } else if (call.session === null || call.session === "") {
      return unauthenticated("invalid_coordination_presentation");
    }
    if (!/^application\/json\b/i.test(call.contentType ?? "") || !isEmptyObject(call.body)) return invalidRequest();
    if (operation === "coordination.open") {
      const replayKey = call.idempotencyKey === null ? null : `${identity}\n${call.idempotencyKey}`;
      const replayed = replayKey === null ? undefined : replays.get(replayKey);
      // A completed keyed replay returns the receipt alone, never the secret.
      if (replayed !== undefined) { call.sessionId = replayed; return { status: 200, json: { sessionId: replayed } }; }
      if (fixture.sessions.filter(session => session.state === "live").length >= fixture.capacity) {
        return { ...operationRefusal("busy", 503, "coordination_capacity", "retry", "not_started"), headers: { "Retry-After": "1" } };
      }
      const sessionId = randomUUID();
      const session: CoordinationSession = {
        sessionId, secret: coordinationSecret(sessionId), identity, state: "live",
        expiresAt: new Date(Date.now() + FIRST_USE_MS).toISOString(), closedAt: null, renewals: 0,
      };
      fixture.sessions.push(session);
      if (replayKey !== null) replays.set(replayKey, sessionId);
      call.sessionId = sessionId;
      return { status: 200, json: { sessionId, secret: session.secret, expiresAt: session.expiresAt } };
    }
    // Renew and close retain nothing, so the runner refuses an idempotency key on them.
    if (call.idempotencyKey !== null) return invalidRequest("idempotency_not_supported");
    const resolved = resolve(call.session!, identity, operation === "coordination.close" ? "close" : "active");
    if (!("sessionId" in resolved)) return resolved;
    call.sessionId = resolved.sessionId;
    if (operation === "coordination.renew") {
      resolved.expiresAt = new Date(Date.now() + IDLE_MS).toISOString();
      resolved.renewals += 1;
      return { status: 200, json: { sessionId: resolved.sessionId, expiresAt: resolved.expiresAt } };
    }
    if (resolved.state === "live") {
      resolved.state = "closed";
      resolved.closedAt = new Date().toISOString();
    }
    return { status: 200, json: { sessionId: resolved.sessionId, closedAt: resolved.closedAt } };
  };

  const deliver = (route: Route, call: CoordinationLifecycleCall, answer: OperationAnswer) => {
    call.status = answer.status;
    const error = (answer.json as { error?: { reason?: unknown } } | null)?.error;
    call.reason = typeof error?.reason === "string" ? error.reason : null;
    // The page may have abandoned the request (reload, sign-out); that is expected.
    return route.fulfill({ status: answer.status, json: answer.json, headers: { "Cache-Control": "no-store", ...answer.headers } }).catch(() => undefined);
  };

  const fixture: CoordinationFixture = {
    sessions: [],
    calls: [],
    reads: [],
    capacity: Number.POSITIVE_INFINITY,
    holds: new Set(),
    beforeRead: null,
    bySecret: secret => (typeof secret === "string" ? fixture.sessions.find(session => session.secret === secret) : undefined),
    expire(sessionId) {
      const session = fixture.sessions.find(candidate => candidate.sessionId === sessionId);
      if (session && session.state === "live") session.state = "expired";
    },
    forget(sessionId) {
      const index = fixture.sessions.findIndex(candidate => candidate.sessionId === sessionId);
      if (index >= 0) fixture.sessions.splice(index, 1);
    },
    lifecycle: operation => fixture.calls.filter(call => call.operation === operation),
    async answer(route, operation, credential) {
      const request = route.request();
      const call: CoordinationLifecycleCall = {
        operation, identity: "identity" in credential ? credential.identity : null, session: headerOf(request, COORDINATION_HEADER),
        authorization: headerOf(request, "authorization"), cookie: headerOf(request, "cookie"), productToken: headerOf(request, "x-worktree-control-token"),
        idempotencyKey: headerOf(request, "idempotency-key"), contentType: headerOf(request, "content-type"), body: parseBody(request),
        status: null, reason: null, sessionId: null,
      };
      fixture.calls.push(call);
      if (fixture.holds.has(operation)) {
        held.push({ operation, route, call, settle: () => settleLifecycle(operation, call, credential) });
        return;
      }
      await deliver(route, call, settleLifecycle(operation, call, credential));
    },
    admit(request, operation, credential) {
      const session = headerOf(request, COORDINATION_HEADER);
      const read: CoordinationReadCall = { operation, identity: "identity" in credential ? credential.identity : null, session, body: parseBody(request), outcome: "credential" };
      fixture.reads.push(read);
      if ("refusal" in credential) return credential.refusal;
      fixture.beforeRead?.(read);
      if (session === null) { read.outcome = "unbound"; return null; }
      const resolved = resolve(session, credential.identity, "active");
      if (!("sessionId" in resolved)) {
        read.outcome = (resolved.json as { error: { reason: string } }).error.reason;
        return resolved;
      }
      read.outcome = "bound";
      return null;
    },
    async releaseHeld(operation, outcome = "answer") {
      const matching = held.filter(entry => operation === undefined || entry.operation === operation);
      for (const entry of matching) held.splice(held.indexOf(entry), 1);
      for (const entry of matching) {
        if (outcome === "abort") await entry.route.abort("connectionreset").catch(() => undefined);
        else await deliver(entry.route, entry.call, outcome === "answer" ? entry.settle() : outcome);
      }
    },
  };
  return fixture;
}

/**
 * Everything the tab keeps where a credential could persist or travel: both
 * storages, the cookies the page can read, the address and the window name.
 */
export async function tabState(page: Page): Promise<{ local: Record<string, string>; session: Record<string, string>; cookie: string; href: string; name: string }> {
  return page.evaluate(() => {
    const entries = (storage: Storage) => Object.fromEntries(Array.from({ length: storage.length }, (_, index) => {
      const key = storage.key(index) ?? "";
      return [key, storage.getItem(key) ?? ""];
    }));
    return { local: entries(localStorage), session: entries(sessionStorage), cookie: document.cookie, href: location.href, name: window.name };
  });
}

/**
 * Where a tab keeps a secret: each storage entry (`local:<key>`,
 * `session:<key>`), `cookie`, `href` or `name` that contains it, with the
 * tab state for further checks. A bound tab holds its own secret under
 * `session:${COORDINATION_STORAGE_KEY}` alone.
 */
export async function secretPlacement(page: Page, secret: string) {
  const state = await tabState(page);
  const holders = [
    ...Object.entries(state.local).filter(([, value]) => value.includes(secret)).map(([key]) => `local:${key}`),
    ...Object.entries(state.session).filter(([, value]) => value.includes(secret)).map(([key]) => `session:${key}`),
    ...(state.cookie.includes(secret) ? ["cookie"] : []), ...(state.href.includes(secret) ? ["href"] : []), ...(state.name.includes(secret) ? ["name"] : []),
  ];
  return { state, holders };
}

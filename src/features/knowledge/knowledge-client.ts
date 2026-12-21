import { isLegacyKnowledgeOperation, type KnowledgeFailure, type KnowledgeInput, type KnowledgeOperation, type KnowledgePage } from "@/shared/contracts/knowledge";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import {
  checkTabCoordination, describeSession, isKnowledgeOperationName, isKnowledgeWrite, knowledgeOperation, legacyKnowledgeTransport, listAllProjects,
  ProjectReadError, projectStatus, tabCoordinationEnd, type ProjectReadCredential, type SessionDescription,
} from "@/features/projects/project-reads-client";

/**
 * The browser data client of the Knowledge views (D3-2b). Every call runs
 * under the dashboard's current session: the account cookie alone, the
 * installation bearer alone, or nothing in open mode; there is no separate
 * Knowledge credential. The content operations, thread creation and the
 * five attachment operations (D3-2c) go to `/api/operations/knowledge.<name>`
 * through the project reads client, with its credential checks, the bounds
 * of each operation and the tab's coordination binding; project discovery
 * and the project header use `project.list` and `project.status`, and the
 * identity `session.describe`. Only the three project writes still deferred
 * to D3-3 (`isLegacyKnowledgeOperation`: archive, restore and runtime
 * linking) use the legacy `/api/knowledge` route, with their original
 * request shape and allowances, never queued. A refusal is never retried on
 * another route, credential or mode, and a submitted write is never sent
 * again by this client.
 *
 * A credential belongs to one mounted session (`createKnowledgeSession`): the
 * dashboard credential and tab handle it was made with, and the callback it
 * reports a lost login to. Its report is made at most once, only while it is
 * active, never for a cancelled request that refused no waiting read (see
 * below), and never for a stale coordination binding, which is a retryable
 * failure of its own (status 0). A late answer of an ended tab handle is
 * never delivered.
 *
 * The account reads of one mounted session (`knowledgeIdentity`,
 * `knowledgeProjects`, `knowledgeProject` and the reads of
 * `knowledgeRequest`, attachment listings, policies, manifest checks and
 * downloads included) take turns: the controller refuses a cookie request
 * whose session check overlaps another one's (`busy`, `admission_refused`),
 * so the parallel discovery, selection and detail reads of a view are sent
 * one after another, in the order they were made, each with all of its own
 * checks when its turn comes. Nothing is retried, and no timer delays a read.
 * A read whose signal is aborted before or while it waits is never sent and
 * rejects at once with the signal's reason. A lost login the session sees
 * (any of its requests, a write included) refuses every read waiting at that
 * moment as a lost login at once, without sending it and without waiting for
 * the read that holds the turn, so no queued read goes out under another
 * account; the loss is reported once, and a read made afterwards waits and is
 * sent as usual. An end of the tab handle refuses every waiting read at once
 * as `coordination_ended`, and a read made after it while the turn is held.
 * Writes and installation or open sessions are not queued.
 *
 * A submitted write keeps whatever effect it may have had through every
 * mapping: a coordination refusal released after the effect (such as
 * `coordination_session_not_live` with `committed` when the binding closed
 * during the final phase) is a `KnowledgeWriteOutcomeError` with that effect,
 * its binding discarded and no lost login; a refusal without a trustworthy
 * body after the write was sent is one with the effect `unknown`, and a 401
 * among them still reports the lost login. Only a person's explicit retry
 * sends the write again, with the same key, under a new binding.
 */

export class KnowledgeClientError extends Error {
  /** The released or local reason; `failure.code` keeps the code the views map. */
  readonly reason: string;
  constructor(readonly failure: KnowledgeFailure, readonly status: number, reason?: string) {
    super(failure.error);
    this.reason = reason ?? failure.code;
  }
}

/**
 * A write whose effect this client cannot rule out: the controller reported
 * it unknown, committed or with unconfirmed cleanup, an earlier attempt with
 * the same key is still running or unknown, or no trustworthy answer arrived
 * after it was sent. It is deliberately not a `KnowledgeClientError`: keep
 * the idempotency key and let a person decide whether to repeat the request
 * with it, which replays a completed write instead of writing again.
 */
export class KnowledgeWriteOutcomeError extends Error {
  constructor(readonly reason: string, readonly effect: "unknown" | "committed" | "cleanup_unconfirmed", readonly status: number) {
    super("The outcome of the Knowledge write is unknown.");
    this.name = "KnowledgeWriteOutcomeError";
  }
}

/** Who mounted the Knowledge view: the installation dashboard in open or token mode, or the account dashboard. */
export type KnowledgeAccess = "open" | "installation" | "account";

/** An opaque handle of one mounted session; only `createKnowledgeSession` makes one. */
export interface KnowledgeCredential { readonly access: KnowledgeAccess | null }

/**
 * The actor the Knowledge view renders for. `principal.id` keys drafts, search
 * state and remounts: the account ID, or `installation` for the installation
 * actor. `installationAuthority` is true only when `session.describe` reports
 * full authority; it enables controls the controller still authorizes on every
 * request. `description` is the validated description itself, a hint for the
 * view and never an authorization decision.
 */
export interface KnowledgeIdentity { principal: { id: string; kind: string }; installationAuthority: boolean; description: SessionDescription }

/**
 * A read waiting for its turn. Exactly one of its members is called, once:
 * `start` when the turn is its own, or `refuse` when it leaves the line
 * unsent (a lost login or the end of the tab handle).
 */
interface Waiter { start(): void; refuse(cause: "lost" | "ended"): void }

/**
 * The turns of a session's account reads: whether one holds the turn, the
 * reads waiting, oldest first, and the tab handle's end signal, listened to
 * only while a read waits.
 */
interface Turns {
  active: boolean;
  readonly waiting: Waiter[];
  readonly ended: AbortSignal | null;
  readonly onEnded: () => void;
}

interface Session {
  readonly credential: ProjectReadCredential;
  readonly tab: TabCoordination;
  /** The local refusal of a credential that may not be used with this view, or null. */
  readonly refusal: string | null;
  /** Whether this session's reads take turns: an account session's. */
  readonly serial: boolean;
  readonly turns: Turns;
  /** A lost login: refuses the waiting reads and reports it, at most once (see `createKnowledgeSession`). */
  lost(signal?: AbortSignal): void;
}

const sessions = new WeakMap<KnowledgeCredential, Session>();

const ACCESS: Readonly<Record<string, KnowledgeAccess>> = Object.freeze({ session: "account", installation: "installation", open: "open" });
const SCOPE: Readonly<Record<KnowledgeAccess, TabCoordination["scope"]>> = Object.freeze({ account: "account", installation: "token", open: "open" });

/** A fresh copy of a supported credential, or null: a scoped agent credential is never a Knowledge credential. */
function copyCredential(credential: ProjectReadCredential): ProjectReadCredential | null {
  const kind: unknown = typeof credential === "object" && credential !== null ? (credential as { kind?: unknown }).kind : undefined;
  if (kind === "session" || kind === "open") return Object.freeze<ProjectReadCredential>({ kind });
  if (kind === "installation") {
    const token: unknown = (credential as { token?: unknown }).token;
    return typeof token === "string" ? Object.freeze<ProjectReadCredential>({ kind, token }) : null;
  }
  return null;
}

/**
 * The credential of one mounted session. `onSessionLost` is called at most
 * once, for a lost login of a request that was not cancelled or that refused
 * waiting reads, and only while `activate`'s registration stands. The tab
 * handle must belong to the credential's scope (and in account scope name
 * the account).
 */
export function createKnowledgeSession(credential: ProjectReadCredential, coordination: TabCoordination, onSessionLost?: () => void) {
  const copy = copyCredential(credential);
  const access = copy ? ACCESS[copy.kind] ?? null : null;
  let refusal: string | null = access === null ? "invalid_credential" : null;
  if (access !== null) {
    const scope: unknown = typeof coordination === "object" && coordination !== null ? coordination.scope : undefined;
    if (scope !== SCOPE[access]) refusal = "coordination_scope_mismatch";
  }
  let active = false;
  let reported = false;
  const serial = access === "account" && refusal === null;
  const ended = serial ? tabCoordinationEnd(coordination) : null;
  const turns: Turns = { active: false, waiting: [], ended, onEnded: () => { refuseWaiting(turns, "ended"); } };
  const handle: KnowledgeCredential = Object.freeze({ access });
  sessions.set(handle, {
    credential: copy ?? Object.freeze<ProjectReadCredential>({ kind: "open" }),
    tab: coordination,
    refusal,
    serial,
    turns,
    lost(signal) {
      // The reads that waited under this login leave the line now; the one holding the turn settles on its own.
      const refused = refuseWaiting(turns, "lost");
      if (!active || reported || (signal?.aborted && refused === 0) || !onSessionLost) return;
      reported = true;
      onSessionLost();
    },
  });
  return { credential: handle, activate() { active = true; return () => { active = false; }; } };
}

const accessDenied = (status: number, reason = "invalid_credential") =>
  new KnowledgeClientError({ code: "invalid_credential", error: "Knowledge access denied." }, status, reason);
const identityUnavailable = (status: number, reason = "load_failed") =>
  new KnowledgeClientError({ code: "load_failed", error: "Could not load knowledge identity." }, status, reason);
const localFailure = (reason: string) => new KnowledgeClientError({ code: reason, error: "Knowledge request refused." }, 0);

/** The session of a handle; a forged or unusable one never sends anything. */
function sessionOf(token: KnowledgeCredential): Session {
  const session = typeof token === "object" && token !== null ? sessions.get(token) : undefined;
  if (!session) throw accessDenied(401);
  if (session.refusal === "invalid_credential") throw accessDenied(401);
  if (session.refusal) throw localFailure(session.refusal);
  return session;
}

/** The most account reads of one session that may wait for their turn. */
export const MAX_WAITING_KNOWLEDGE_READS = 32;

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException("The operation was aborted.", "AbortError");

/** Stops listening for the tab handle's end once no read waits, so a session never keeps a listener it does not need. */
function idle(turns: Turns): void {
  if (turns.waiting.length === 0) turns.ended?.removeEventListener("abort", turns.onEnded);
}

/** Adds a read at the end of the line; the first one waiting starts listening for the tab handle's end. */
function enqueue(turns: Turns, waiter: Waiter): void {
  turns.waiting.push(waiter);
  if (turns.waiting.length === 1) turns.ended?.addEventListener("abort", turns.onEnded, { once: true });
}

/** Refuses every read waiting now, oldest first, without sending any; returns how many there were. */
function refuseWaiting(turns: Turns, cause: "lost" | "ended"): number {
  const refused = turns.waiting.splice(0);
  idle(turns);
  for (const waiter of refused) waiter.refuse(cause);
  return refused.length;
}

/** Hands the turn to the oldest waiting read, or frees it. */
function release(turns: Turns): void {
  const next = turns.waiting.shift();
  idle(turns);
  if (next) next.start(); else turns.active = false;
}

/** Calls `read` now, holding the turn until it settles, however it settles. */
function holdTurn<T>(turns: Turns, read: () => Promise<T>): Promise<T> {
  const sent = (async () => read())();
  void sent.then(() => release(turns), () => release(turns));
  return sent;
}

/**
 * Runs `read` in its turn among the session's account reads (see the module
 * comment); the read of any other session runs at once. `read` is called at
 * most once, only in its turn and never after its signal aborted. `ended` is
 * the refusal of a read that waited past the end of the tab handle: the one
 * the read itself would have met.
 */
function inTurn<T>(session: Session, signal: AbortSignal | undefined, read: () => Promise<T>,
  ended: () => unknown = () => localFailure("coordination_ended")): Promise<T> {
  if (!session.serial) return read();
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  const { turns } = session;
  if (!turns.active) {
    turns.active = true;
    return holdTurn(turns, read);
  }
  if (turns.ended?.aborted) return Promise.reject(ended());
  if (turns.waiting.length >= MAX_WAITING_KNOWLEDGE_READS) return Promise.reject(localFailure("too_many_reads"));
  return new Promise<T>((resolve, reject) => {
    const waiter: Waiter = {
      start() {
        signal?.removeEventListener("abort", abandon);
        if (signal?.aborted) { reject(abortReason(signal)); release(turns); return; }
        holdTurn(turns, read).then(resolve, reject);
      },
      refuse(cause) {
        signal?.removeEventListener("abort", abandon);
        // After a lost login the read is never sent, perhaps under another account; after an end, under no view.
        reject(cause === "lost" ? accessDenied(401, "session_lost") : ended());
      },
    };
    /** A read abandoned while it waits leaves the line at once; the one holding the turn keeps it. */
    function abandon() {
      const index = turns.waiting.indexOf(waiter);
      if (index < 0) return;
      turns.waiting.splice(index, 1);
      idle(turns);
      reject(abortReason(signal!));
    }
    enqueue(turns, waiter);
    signal?.addEventListener("abort", abandon, { once: true });
  });
}

/** Effects a write refusal can report that leave the request's outcome open. */
const UNCERTAIN_EFFECTS: ReadonlySet<string> = new Set(["unknown", "committed", "cleanup_unconfirmed"]);
/** Refusals of a write whose key belongs to an attempt that may still take or have taken effect. */
const UNCERTAIN_REASONS: ReadonlySet<string> = new Set(["request_in_progress", "previous_attempt_outcome_unknown"]);

/**
 * A failure as the views see it. A lost login (any 401 that is not a
 * coordination refusal: those reach here with status 0) is reported to the
 * owning session and keeps the `invalid_credential` code; any other answer
 * keeps the released status and reason. A write whose effect is open is a
 * `KnowledgeWriteOutcomeError` even then: the lost login is still reported,
 * and a coordination refusal keeps the effect it released. Cancellation keeps
 * the signal's reason.
 */
function viewFailure(session: Session, error: unknown, write: boolean, signal: AbortSignal | undefined): unknown {
  if (!(error instanceof ProjectReadError)) return error;
  if (error.status === 401) session.lost(signal);
  const effect = error.effect !== null && UNCERTAIN_EFFECTS.has(error.effect) ? error.effect as KnowledgeWriteOutcomeError["effect"] : null;
  if (write && (effect !== null || UNCERTAIN_REASONS.has(error.reason))) return new KnowledgeWriteOutcomeError(error.reason, effect ?? "unknown", error.status);
  if (error.status === 401) return accessDenied(401, error.reason);
  return new KnowledgeClientError({ code: error.reason, error: "Knowledge request failed." }, error.status, error.reason);
}

const FAILURE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** The media type the legacy route answers with; a refusal in any other is not the route's own. */
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const MAX_FAILURE_TEXT = 1000;
const MAX_VIOLATIONS = 100;

/** Whether a legacy refusal body is one the route releases: an object with a code in its grammar. */
function releasedLegacyFailure(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && typeof (value as { code?: unknown }).code === "string" && FAILURE_CODE.test((value as { code: string }).code);
}

/** The fields of a legacy refusal the views read, each checked; nothing else is kept. */
function legacyFailure(value: unknown): KnowledgeFailure {
  const body = typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const failure: KnowledgeFailure = {
    code: typeof body.code === "string" && FAILURE_CODE.test(body.code) ? body.code : "request_failed",
    error: typeof body.error === "string" && body.error.length <= MAX_FAILURE_TEXT ? body.error : "Knowledge request failed.",
  };
  if (typeof body.currentRevision === "number" && Number.isSafeInteger(body.currentRevision) && body.currentRevision >= 1) failure.currentRevision = body.currentRevision;
  const details = body.details;
  if (typeof details === "object" && details !== null && !Array.isArray(details)) {
    const { violations, recovery } = details as Record<string, unknown>;
    if (Array.isArray(violations) && violations.length <= MAX_VIOLATIONS && violations.every(item => typeof item === "object" && item !== null && !Array.isArray(item))
      && typeof recovery === "string" && recovery.length <= MAX_FAILURE_TEXT) {
      failure.details = { violations: violations.map(item => ({ ...(item as object) })) as NonNullable<KnowledgeFailure["details"]>["violations"], recovery };
    }
  }
  return failure;
}

/**
 * One deferred project write on `/api/knowledge`, as before D3-2b: `{
 * operation, input }` with the key inside the input and the route's own
 * request and response allowances (64 KiB). Every deferred operation is a
 * write. Only the credential is the session's, exclusively, and only while
 * its tab handle is live.
 *
 * A sent write's refusal rules its effect out only when it is definite: the
 * route's own (its JSON media type and a body in its grammar) and not a
 * server failure. Any other refusal, a 401 included, is a
 * `KnowledgeWriteOutcomeError` with the effect `unknown`; a 401 still reports
 * the lost login. An answer after the tab handle ended delivers nothing and
 * reports no lost login: the write keeps `committed` for a valid success,
 * `unknown` for any other answer except a definite refusal.
 */
async function legacyRequest<T>(session: Session, operation: string, input: unknown, signal: AbortSignal | undefined): Promise<T> {
  let transport: ReturnType<typeof legacyKnowledgeTransport>;
  try { transport = legacyKnowledgeTransport(session.credential, session.tab); } catch (error) { throw viewFailure(session, error, false, signal); }
  const uncertain = (reason: string, effect: KnowledgeWriteOutcomeError["effect"] = "unknown") => new KnowledgeWriteOutcomeError(reason, effect, 0);
  let response: Response;
  try {
    response = await fetch("/api/knowledge", {
      method: "POST", mode: "same-origin", cache: "no-store", credentials: transport.credentials, redirect: "error", referrerPolicy: "strict-origin",
      headers: transport.headers, body: JSON.stringify({ operation, input }), signal,
    });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    throw uncertain("transport_failed");
  }
  let value: unknown;
  try { value = await response.json(); } catch {
    if (signal?.aborted) throw signal.reason;
    value = undefined;
  }
  const success = response.status === 200 && typeof value === "object" && value !== null && !Array.isArray(value);
  // A torn or foreign refusal (another media type or body) is not the route's own.
  const released = !response.ok && JSON_TYPE.test(response.headers.get("Content-Type") ?? "") && releasedLegacyFailure(value);
  const definite = released && response.status < 500;
  // An answer that arrives after the tab handle ended belongs to no current view: nothing of it is delivered.
  if (!transport.live()) throw definite ? localFailure("coordination_ended") : uncertain("coordination_ended", success ? "committed" : "unknown");
  // HTTP status is authoritative even if an expired-session answer has no JSON body.
  if (response.status === 401) {
    session.lost(signal);
    // Only the route's own refusal shows that a sent write was refused before its effect.
    if (!definite) throw new KnowledgeWriteOutcomeError("malformed_error", "unknown", 401);
    throw new KnowledgeClientError({ ...legacyFailure(value), code: "invalid_credential" }, 401);
  }
  if (!response.ok) {
    const failure = legacyFailure(value);
    if (response.status >= 500) throw new KnowledgeWriteOutcomeError(failure.code, "unknown", response.status);
    // A torn or foreign refusal of a sent write cannot show that nothing was written.
    if (!released) throw new KnowledgeWriteOutcomeError("malformed_error", "unknown", response.status);
    throw new KnowledgeClientError(failure, response.status);
  }
  if (!success) throw uncertain("malformed_response");
  return value as T;
}

const IDEMPOTENCY_FIELD = "idempotencyKey";

/**
 * One Knowledge operation for the views. A content or attachment operation or
 * thread creation sends its input without `idempotencyKey`, whose value,
 * required on a write (an upload included) and refused on a read, becomes the
 * `Idempotency-Key` header; thread creation resolves as `{ value: thread }`
 * and an upload as `{ value: attachment }`. An attachment answer is the
 * checked copy the project reads client delivers: a download is `{
 * attachment, dataBase64, disposition }` whose bytes have the attachment's
 * size and digest. `project` and `projects` are not operations here: use
 * `knowledgeProject` and `knowledgeProjects`.
 */
export async function knowledgeRequest<T, K extends KnowledgeOperation = KnowledgeOperation>(token: KnowledgeCredential, operation: K, input: KnowledgeInput<K>, signal?: AbortSignal): Promise<T> {
  const session = sessionOf(token);
  // Every deferred operation is a write: sent at once, never queued.
  if (isLegacyKnowledgeOperation(operation)) return legacyRequest<T>(session, operation, input, signal);
  if (!isKnowledgeOperationName(operation)) throw localFailure("unsupported_operation");
  const write = isKnowledgeWrite(operation);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw localFailure("invalid_input");
  const { [IDEMPOTENCY_FIELD]: key, ...rest } = input as unknown as Record<string, unknown>;
  const present = Object.prototype.hasOwnProperty.call(input, IDEMPOTENCY_FIELD);
  if (write ? typeof key !== "string" : present) throw localFailure("invalid_idempotency_key");
  const send = async (): Promise<T> => {
    try {
      const result: unknown = await knowledgeOperation(session.credential, operation, rest, { signal, tab: session.tab, ...(write ? { idempotencyKey: key as string } : {}) });
      return result as T;
    } catch (error) {
      throw viewFailure(session, error, write, signal);
    }
  };
  // A write is never queued: it is sent at once, as the person submitted it.
  return write ? send() : inTurn(session, signal, send);
}

/** A refusal of the identity read is an access error; anything untrustworthy is a load failure, never an identity. */
function describeFailure(session: Session, error: unknown, signal: AbortSignal | undefined): unknown {
  if (!(error instanceof ProjectReadError)) return error;
  if (error.status === 401) { session.lost(signal); return accessDenied(401, error.reason); }
  if (error.status === 403) return accessDenied(403, error.reason);
  if (error.status === 0 && error.reason === "invalid_credential") return accessDenied(401);
  return identityUnavailable(error.status, error.reason);
}

/**
 * The Knowledge actor, from `session.describe` with exactly the session's
 * credential; `access` must name that credential's view. In account scope the
 * described account must be the tab's: another account is a lost login.
 */
export async function knowledgeIdentity(token: KnowledgeCredential, access: KnowledgeAccess, signal?: AbortSignal): Promise<KnowledgeIdentity> {
  const session = sessionOf(token);
  if (token.access !== access) throw accessDenied(401);
  return inTurn(session, signal, async () => {
    let description: SessionDescription;
    try {
      checkTabCoordination(session.credential, session.tab);
      description = await describeSession(session.credential, signal);
      checkTabCoordination(session.credential, session.tab);
    } catch (error) {
      throw describeFailure(session, error, signal);
    }
    if (access === "account" && description.actor.accountId !== session.tab.accountId) {
      session.lost(signal);
      throw accessDenied(401, "account_changed");
    }
    return {
      principal: { id: description.actor.accountId ?? "installation", kind: description.actor.kind },
      installationAuthority: description.fullAuthority === true,
      description,
    };
  }, () => identityUnavailable(0, "coordination_ended"));
}

/** Projects per discovery page, as the legacy `projects` default. */
export const KNOWLEDGE_PROJECT_PAGE_SIZE = 25;
/** The legacy page offset bound. */
const MAX_PROJECT_OFFSET = 1_000_000;

export interface KnowledgeProjectEntry { id: string; name: string; status: "active" | "archived" }
export interface KnowledgeProjectHeader extends KnowledgeProjectEntry { revision: number; writable: boolean }

/**
 * One page of the projects the session may read, from every `project.list`
 * page: registrations without a project are left out, the rest ordered by
 * name and then ID, as the legacy listing was, and paged locally.
 */
export async function knowledgeProjects(token: KnowledgeCredential, offset: number, signal?: AbortSignal): Promise<KnowledgePage<KnowledgeProjectEntry>> {
  const session = sessionOf(token);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_PROJECT_OFFSET) throw localFailure("invalid_offset");
  const listed = await inTurn(session, signal, async () => {
    try { return await listAllProjects(session.credential, signal, session.tab); } catch (error) { throw viewFailure(session, error, false, signal); }
  });
  const projects: KnowledgeProjectEntry[] = [];
  for (const item of listed) if (item.projectId !== null && item.status !== null) projects.push({ id: item.projectId, name: item.name, status: item.status });
  projects.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const end = offset + KNOWLEDGE_PROJECT_PAGE_SIZE;
  return { items: projects.slice(offset, end), nextOffset: end < projects.length ? end : null };
}

/** The header of one project from its detailed `project.status`; nothing the status does not report. */
export async function knowledgeProject(token: KnowledgeCredential, projectId: string, signal?: AbortSignal): Promise<KnowledgeProjectHeader> {
  const session = sessionOf(token);
  return inTurn(session, signal, async () => {
    try {
      const status = await projectStatus(session.credential, projectId, signal, session.tab);
      return { id: status.projectId, name: status.name, status: status.status, revision: status.revision, writable: status.writable };
    } catch (error) {
      throw viewFailure(session, error, false, signal);
    }
  });
}

export function isKnowledgeAccessError(error: unknown): boolean {
  return error instanceof KnowledgeClientError && (error.status === 401 || error.status === 403);
}

export function isKnowledgeSessionLoss(error: unknown): boolean {
  return error instanceof KnowledgeClientError && error.status === 401;
}

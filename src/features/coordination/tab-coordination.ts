/**
 * The browser tab's coordination binding (D1c-2, OPEN-2): at most one
 * coordination session per tab and dashboard identity, opened lazily by the
 * project reads client on its first bound read and presented on the project
 * list pages and the project status and worktree reads. It imports nothing.
 *
 * - `beginTabCoordination(scope, accountId)` returns the tab's instance for
 *   that identity. Repeating it for the same identity (a re-render, a locale
 *   change) returns the same instance; another identity ends the current one
 *   first, without a close.
 * - `endTabCoordination()` invalidates the instance: memory, the tab storage
 *   entry, the Web Lock and every lifecycle request still pending, whose late
 *   answer is dropped, and aborts the instance's end signal. With `close: true` it first dispatches one bounded,
 *   best-effort `coordination.close` with the last in-memory credential and
 *   returns at once, so a sign-out that follows is never delayed.
 *
 * The secret is kept in memory and, beside its session ID and a random lock
 * nonce, under the one sessionStorage key `worktree-control.coordination.v1`.
 * Nothing goes to persistent storage, a log, an error, a message between tabs
 * or a lock name. A refused or missing tab storage leaves a memory-only
 * binding. A stored binding is adopted only by the first instance of a
 * reloaded document with the same scope and identity, and only once it holds
 * the binding's exclusive Web Lock; the original tab holds that lock for as
 * long as it uses the binding. A duplicated tab, which inherits a copy of the
 * entry while the original still holds the lock, discards its copy without
 * sending or closing anything. Without Web Locks nothing is stored or adopted.
 * There is no heartbeat: an adopted binding is renewed once by its first read,
 * and bound reads record their own use. A renew that fails without showing
 * the binding stale or the login lost (no answer, its deadline, a retryable
 * refusal, an unknown outcome) keeps the adopted binding with its lock and
 * entry, so a later independent read renews it again instead of opening
 * another session; so does a renew that succeeded when the account
 * confirmation that follows it fails the same way. A newly opened session is
 * never kept before it was confirmed. Nothing is retried automatically.
 *
 * A capacity refusal leaves a read unbound only outside `account` scope and
 * only before the instance first held or adopted a binding; this holds for the
 * refused request's waiters and for the cool-down alike. An `account` tab is
 * never read unbound.
 */

export type TabCoordinationScope = "open" | "token" | "account";

/** The public handle of a tab's binding; it carries no secret. Pass it to the project reads. */
export interface TabCoordination {
  readonly scope: TabCoordinationScope;
  /** The account the binding must belong to (scope `account`), otherwise `null`. */
  readonly accountId: string | null;
}

// The port below is for the project reads client alone: it performs the lifecycle requests and their checks.

/** The credential of the request that established or used a binding, held in memory only. */
export interface CoordinationCredential {
  readonly headers: Readonly<Record<string, string>>;
  readonly credentials: RequestCredentials;
}
/** One session as the tab presents it. The object's identity names the binding in `discard`. */
export interface CoordinationSecret { readonly sessionId: string; readonly secret: string }
/**
 * What `establish` gets: an adopted binding to renew (or `null` to open), and the lifecycle request's own signal.
 * `retain`, called before `establish` rejects after a transient failure of the candidate's renew or of the account
 * confirmation of the renewed candidate, keeps the candidate for a later read's renew with the same credential. It
 * has no effect without a candidate or once the request was stopped by an end or an interruption, and it is never
 * called for a newly opened session.
 */
export interface CoordinationTask { readonly candidate: CoordinationSecret | null; readonly signal: AbortSignal; retain(): void }
/** What `establish` resolves with. `capacity`: the open was refused for lack of session capacity; nothing was presented. */
export type CoordinationEstablished = { readonly kind: "bound"; readonly binding: CoordinationSecret } | { readonly kind: "capacity" };
/**
 * What `acquire` resolves with. A `capacity` outcome is `unbound` only outside `account` scope and before
 * this instance first held or adopted a binding; otherwise the read must fail rather than continue unbound.
 */
export type CoordinationOutcome = { readonly kind: "bound"; readonly binding: CoordinationSecret } | { readonly kind: "capacity"; readonly unbound: boolean };
export type CoordinationEstablish = (task: CoordinationTask) => Promise<CoordinationEstablished>;

export interface CoordinationPort {
  readonly scope: TabCoordinationScope;
  readonly accountId: string | null;
  /** False once the instance ended. */
  readonly live: boolean;
  /** Aborts with `TabCoordinationEnded` once the instance ended, so work waiting on the handle can stop at once. */
  readonly ended: AbortSignal;
  /**
   * The binding to present with `credential`, or `capacity`. Concurrent
   * callers share one lifecycle request; the caller's `signal` rejects only
   * its own wait, with the signal's reason. A binding is never handed to a
   * different credential: it is discarded and a new one established.
   * Rejects with `TabCoordinationEnded` once the instance ended, and with a
   * plain `Error` after a few rounds of conflicting credentials.
   */
  acquire(credential: CoordinationCredential, establish: CoordinationEstablish, signal?: AbortSignal): Promise<CoordinationOutcome>;
  /** Forgets this binding (memory, storage and lock) without a close, if it is still the current one. */
  discard(binding: CoordinationSecret): void;
  /** Stops the pending lifecycle request at once and rejects its waiters with `reason` (a sibling's lost login). */
  interrupt(reason: unknown): void;
}

export class TabCoordinationEnded extends Error {
  constructor() {
    super("Tab coordination ended.");
    this.name = "TabCoordinationEnded";
  }
}

export const COORDINATION_STORAGE_KEY = "worktree-control.coordination.v1";
const LOCK_PREFIX = "worktree-control.coordination.v1.";
/** A lifecycle request is stopped after this long; the controller's own request deadline is 10 s. */
const LIFECYCLE_DEADLINE_MS = 15_000;
/** The explicit close is abandoned after this long. */
const CLOSE_DEADLINE_MS = 5_000;
/** After a capacity refusal, no other open is tried for this long; see `CoordinationOutcome` for what a read may do meanwhile. */
const CAPACITY_COOLDOWN_MS = 30_000;
const MAX_STORED_LENGTH = 1024;
const MAX_ACCOUNT_ID_LENGTH = 256;
/** A waiter whose credential differs from a pending request's waits for it at most this many times. */
const MAX_ACQUIRE_ROUNDS = 4;

/** `randomUUID`'s lowercase version-4 form, as the controller issues session IDs. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const NONCE = /^[0-9a-f]{32}$/;

/** The controller's secret grammar for this session: `wcs_<sessionId>_<64 hex>`, 105 characters. */
export function validCoordinationSecret(sessionId: unknown, secret: unknown): boolean {
  return typeof sessionId === "string" && SESSION_ID.test(sessionId) && typeof secret === "string" && secret.length === 105
    && secret.startsWith(`wcs_${sessionId}_`) && HEX64.test(secret.slice(41));
}

// Environment: every access may be missing or throw; each failure leaves a memory-only binding.

function tabStorage(): Storage | null {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}
function readStored(): string | null {
  try { return tabStorage()?.getItem(COORDINATION_STORAGE_KEY) ?? null; } catch { return null; }
}
function writeStored(value: string): void {
  try { tabStorage()?.setItem(COORDINATION_STORAGE_KEY, value); } catch { /* Memory only. */ }
}
function removeStored(): void {
  try { tabStorage()?.removeItem(COORDINATION_STORAGE_KEY); } catch { /* Nothing more can be done. */ }
}

type Locks = { request(name: string, options: { mode: "exclusive"; ifAvailable: true }, callback: (lock: unknown) => unknown): Promise<unknown> };
function lockManager(): Locks | null {
  try {
    const locks = (globalThis.navigator as { locks?: Locks } | undefined)?.locks;
    return locks && typeof locks.request === "function" ? locks : null;
  } catch { return null; }
}

/** Whether this document was loaded by a reload (Navigation Timing); anything else, or no answer, is not. */
function reloaded(): boolean {
  try {
    const [entry] = globalThis.performance?.getEntriesByType?.("navigation") ?? [];
    return (entry as { type?: unknown } | undefined)?.type === "reload";
  } catch { return false; }
}

function nonce(): string | null {
  try {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  } catch { return null; }
}

interface LockHold { readonly granted: Promise<boolean>; isGranted(): boolean; release(): void }

/** Asks for the exclusive lock without waiting for it. It is held until `release`, or never granted. */
function requestLock(name: string): LockHold {
  let released = false, held = false, free: () => void = () => undefined;
  const locks = lockManager();
  const granted = !locks ? Promise.resolve(false) : new Promise<boolean>(resolve => {
    try {
      const pending = locks.request(name, { mode: "exclusive", ifAvailable: true }, lock => {
        if (!lock || released) { resolve(false); return undefined; }
        held = true;
        resolve(true);
        return new Promise<void>(done => { free = done; });
      });
      Promise.resolve(pending).catch(() => resolve(false));
    } catch { resolve(false); }
  });
  return { granted, isGranted: () => held && !released, release: () => { released = true; held = false; free(); } };
}

interface StoredBinding { v: 1; scope: TabCoordinationScope; accountId: string | null; sessionId: string; secret: string; lock: string }

function parseStored(raw: string | null): StoredBinding | null {
  if (raw === null || raw.length > MAX_STORED_LENGTH) return null;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return null; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().join(",");
  if (keys !== "accountId,lock,scope,secret,sessionId,v" || record.v !== 1) return null;
  const { scope, accountId, sessionId, secret, lock } = record;
  if (scope !== "open" && scope !== "token" && scope !== "account") return null;
  if (scope === "account" ? !validAccountId(accountId) : accountId !== null) return null;
  if (!validCoordinationSecret(sessionId, secret) || typeof lock !== "string" || !NONCE.test(lock)) return null;
  return { v: 1, scope, accountId: accountId as string | null, sessionId: sessionId as string, secret: secret as string, lock };
}

function validAccountId(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_ACCOUNT_ID_LENGTH) return false;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** The binding's lock and storage entry. The entry is written once the lock is held, and removed only if it is still this one. */
class Keeper {
  private released = false;
  private readonly serialized: string;
  constructor(record: StoredBinding, readonly lock: LockHold) {
    this.serialized = JSON.stringify(record);
    void lock.granted.then(granted => { if (granted && !this.released) writeStored(this.serialized); });
  }
  release(): void {
    if (this.released) return;
    this.released = true;
    this.lock.release();
    if (readStored() === this.serialized) removeStored();
  }
}

interface Held {
  readonly secret: CoordinationSecret;
  /**
   * The credential the binding was established or renewed with; for an adopted binding, the one its last
   * failed renew presented, or `null` before its first read.
   */
  readonly credential: CoordinationCredential | null;
  readonly key: string | null;
  readonly keeper: Keeper | null;
}

interface Task {
  readonly key: string;
  readonly credential: CoordinationCredential;
  readonly promise: Promise<CoordinationOutcome>;
  settled: boolean;
  fail(reason: unknown): void;
}

const credentialKey = (credential: CoordinationCredential) => `${credential.credentials}\n${credential.headers.Authorization ?? ""}`;
const copyCredential = (credential: CoordinationCredential): CoordinationCredential =>
  Object.freeze({ headers: Object.freeze({ ...credential.headers }), credentials: credential.credentials });

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** Rejects with the signal's reason when it aborts first; the shared promise itself is never cancelled. */
function waitFor<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(abortReason(signal));
    signal.addEventListener("abort", stop, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); },
    );
  });
}

/** One bounded best-effort close, dispatched now. Its answer is not read; nothing is reported or retried. */
function sendClose(credential: CoordinationCredential, secret: string): void {
  try {
    const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(CLOSE_DEADLINE_MS) : undefined;
    void fetch("/api/operations/coordination.close", {
      method: "POST", mode: "same-origin", cache: "no-store", credentials: credential.credentials, redirect: "error",
      referrerPolicy: "strict-origin", keepalive: true, headers: { ...credential.headers, "Coordination-Session": secret }, body: "{}", signal,
    }).then(response => { void response.body?.cancel().catch(() => undefined); }, () => undefined);
  } catch { /* Best effort. */ }
}

class Instance {
  live = true;
  /** Aborted by `end`, after everything else of the instance was stopped. */
  readonly ending = new AbortController();
  readonly tab: TabCoordination;
  readonly port: CoordinationPort;
  private binding: Held | null = null;
  /**
   * An adopted binding: its lock decision, then (once granted) the binding until its first read settles,
   * or again after a renew that failed transiently.
   */
  private adoption: Promise<Held | null> | null = null;
  private adopted: Held | null = null;
  private task: Task | null = null;
  private capacityUntil = 0;
  /** Whether this instance has held or adopted a binding: from then on a capacity refusal never leaves a read unbound. */
  private seen = false;

  constructor(readonly scope: TabCoordinationScope, readonly accountId: string | null, readonly key: string, restored: StoredBinding | null) {
    this.tab = Object.freeze({ scope, accountId });
    this.port = portOf(this);
    if (restored) this.adopt(restored);
  }

  interrupt(reason: unknown): void {
    this.task?.fail(reason);
  }

  private adopt(record: StoredBinding): void {
    const lock = requestLock(LOCK_PREFIX + record.lock);
    const held: Held = { secret: Object.freeze({ sessionId: record.sessionId, secret: record.secret }), credential: null, key: null, keeper: new Keeper(record, lock) };
    this.adoption = lock.granted.then(granted => {
      if (!granted || !this.live) { held.keeper?.release(); return null; }
      this.adopted = held;
      this.seen = true;
      return held;
    });
  }

  async acquire(credential: CoordinationCredential, establish: CoordinationEstablish, signal?: AbortSignal): Promise<CoordinationOutcome> {
    const key = credentialKey(credential);
    for (let round = 0; ; round++) {
      if (!this.live) throw new TabCoordinationEnded();
      if (signal?.aborted) throw abortReason(signal);
      const current = this.binding;
      if (current) {
        if (current.key === key) return { kind: "bound", binding: current.secret };
        // Another credential's session is never presented: forget it and establish a new one.
        this.drop(current);
      }
      const task = this.task;
      if (task && task.key !== key) {
        if (round >= MAX_ACQUIRE_ROUNDS) throw new Error("Tab coordination is busy.");
        await waitFor(task.promise.then(() => undefined, () => undefined), signal);
        continue;
      }
      if (task) return await waitFor(task.promise, signal);
      if (!this.adoption && Date.now() < this.capacityUntil) return { kind: "capacity", unbound: this.unbound() };
      return await waitFor(this.start(credential, key, establish).promise, signal);
    }
  }

  /** Whether a capacity refusal may leave a read unbound: never in `account` scope, never once a binding was held or adopted. */
  private unbound(): boolean {
    return this.scope !== "account" && !this.seen;
  }

  private start(credential: CoordinationCredential, key: string, establish: CoordinationEstablish): Task {
    const controller = new AbortController();
    // The deadline stops only the lifecycle request; `establish` then rejects and the task fails through it.
    const timer = setTimeout(() => controller.abort(new DOMException("The coordination request timed out.", "TimeoutError")), LIFECYCLE_DEADLINE_MS);
    let reject: (reason: unknown) => void = () => undefined, resolve: (value: CoordinationOutcome) => void = () => undefined;
    const promise = new Promise<CoordinationOutcome>((ok, fail) => { resolve = ok; reject = fail; });
    // Waiters that gave up leave the shared rejection without a handler.
    promise.catch(() => undefined);
    // Settling detaches the task at once, so a caller that retries after its rejection starts a new one.
    const settle = () => {
      task.settled = true;
      clearTimeout(timer);
      if (this.task === task) this.task = null;
    };
    const task: Task = {
      key, credential: copyCredential(credential), promise, settled: false,
      fail: reason => {
        if (task.settled) return;
        settle();
        controller.abort(reason);
        reject(reason);
      },
    };
    const succeed = (outcome: CoordinationOutcome) => { settle(); resolve(outcome); };
    this.task = task;
    const adoption = this.adoption;
    this.adoption = null;
    void (async () => {
      let candidate = adoption ? await adoption : null;
      if (task.settled) { this.forgetAdopted(candidate); return; }
      // A binding kept after a failed renew is presented again only with the credential that renewed it.
      if (candidate && candidate.key !== null && candidate.key !== key) { this.forgetAdopted(candidate); candidate = null; }
      let retained = false;
      let outcome: CoordinationEstablished;
      try {
        outcome = await establish({ candidate: candidate?.secret ?? null, signal: controller.signal, retain: () => { retained = true; } });
      } catch (error) {
        if (candidate && retained && !task.settled && this.live) this.retainAdopted(candidate, task.credential, key);
        else this.forgetAdopted(candidate);
        task.fail(error);
        return;
      }
      // A late answer after an end or an interruption is dropped: its session is neither used nor closed.
      if (task.settled || !this.live) { this.forgetAdopted(candidate); return; }
      if (outcome.kind === "capacity") {
        this.forgetAdopted(candidate);
        this.capacityUntil = Date.now() + CAPACITY_COOLDOWN_MS;
        succeed({ kind: "capacity", unbound: this.unbound() });
        return;
      }
      const { sessionId, secret } = outcome.binding;
      if (!validCoordinationSecret(sessionId, secret)) { this.forgetAdopted(candidate); task.fail(new TypeError("Invalid coordination binding.")); return; }
      let held: Held;
      if (candidate && candidate.secret.sessionId === sessionId && candidate.secret.secret === secret) {
        held = { secret: candidate.secret, credential: task.credential, key, keeper: candidate.keeper };
        this.adopted = null;
      } else {
        this.forgetAdopted(candidate);
        held = { secret: Object.freeze({ sessionId, secret }), credential: task.credential, key, keeper: this.keep(sessionId, secret) };
      }
      this.binding = held;
      this.seen = true;
      this.capacityUntil = 0;
      succeed({ kind: "bound", binding: held.secret });
    })().catch((error: unknown) => { task.fail(error); });
    return task;
  }

  /** A new binding's keeper: memory only without Web Locks or randomness. */
  private keep(sessionId: string, secret: string): Keeper | null {
    const lock = nonce();
    if (lock === null || !lockManager()) return null;
    return new Keeper({ v: 1, scope: this.scope, accountId: this.accountId, sessionId, secret, lock }, requestLock(LOCK_PREFIX + lock));
  }

  /**
   * Keeps an adopted binding, its lock and its entry after a transient failure of its renew or of the account
   * confirmation that followed a successful renew, so that the next read renews it again with the same credential
   * instead of opening another session. Nothing is retried here.
   */
  private retainAdopted(candidate: Held, credential: CoordinationCredential, key: string): void {
    if (this.adopted !== candidate || !candidate.keeper?.lock.isGranted()) { this.forgetAdopted(candidate); return; }
    const held: Held = { secret: candidate.secret, credential, key, keeper: candidate.keeper };
    this.adopted = held;
    this.adoption = Promise.resolve(held);
  }

  private forgetAdopted(candidate: Held | null): void {
    if (!candidate) return;
    candidate.keeper?.release();
    if (this.adopted === candidate) this.adopted = null;
  }

  private drop(held: Held): void {
    held.keeper?.release();
    if (this.binding === held) this.binding = null;
  }

  discard(binding: CoordinationSecret): void {
    if (this.binding?.secret === binding) this.drop(this.binding);
  }

  /** The implied credential of an adopted binding before its first read; a bearer is never known then. */
  private implied(): CoordinationCredential | null {
    const headers = { "Content-Type": "application/json", Accept: "application/json" };
    if (this.scope === "account") return { headers, credentials: "same-origin" };
    if (this.scope === "open") return { headers, credentials: "omit" };
    return null;
  }

  end(close: boolean): void {
    if (!this.live) return;
    this.live = false;
    // An adopted binding counts only once its lock is held: a duplicated tab never closes the original's session.
    const adopted = this.adopted?.keeper?.lock.isGranted() ? this.adopted : null;
    const closable = this.binding ?? adopted;
    const credential = this.binding?.credential ?? this.task?.credential ?? adopted?.credential ?? this.implied();
    if (close && closable && credential) sendClose(credential, closable.secret.secret);
    this.task?.fail(new TabCoordinationEnded());
    this.task = null;
    if (this.binding) this.drop(this.binding);
    this.forgetAdopted(this.adopted);
    this.adoption = null;
    removeStored();
    this.ending.abort(new TabCoordinationEnded());
  }
}

/** The instance's port; it exposes nothing but the port's members. */
function portOf(instance: Instance): CoordinationPort {
  return Object.freeze({
    scope: instance.scope, accountId: instance.accountId,
    get live() { return instance.live; },
    ended: instance.ending.signal,
    acquire: (credential: CoordinationCredential, establish: CoordinationEstablish, signal?: AbortSignal) => instance.acquire(credential, establish, signal),
    discard: (binding: CoordinationSecret) => { instance.discard(binding); },
    interrupt: (reason: unknown) => { instance.interrupt(reason); },
  });
}

const ports = new WeakMap<TabCoordination, CoordinationPort>();
let current: Instance | null = null;
/** Only the first instance of a document may adopt a stored binding. */
let restoreChecked = false;

function identityKey(scope: TabCoordinationScope, accountId: string | null): string {
  return scope === "account" ? `account\n${accountId ?? ""}` : scope;
}

/**
 * The tab's binding for this identity. `accountId` names the signed-in
 * account for `account` and is ignored otherwise; an `account` handle without
 * a valid one is refused by every bound read.
 */
export function beginTabCoordination(scope: TabCoordinationScope, accountId?: string): TabCoordination {
  if (scope !== "open" && scope !== "token" && scope !== "account") throw new TypeError("Unknown coordination scope.");
  const account = scope === "account" && validAccountId(accountId) ? accountId : null;
  const key = identityKey(scope, account);
  if (current?.live && current.key === key) return current.tab;
  current?.end(false);
  let restored: StoredBinding | null = null;
  if (!restoreChecked) {
    restoreChecked = true;
    const raw = readStored();
    // Removed at once; written back only by the holder of its lock.
    if (raw !== null) removeStored();
    const record = parseStored(raw);
    if (record && reloaded() && lockManager() && identityKey(record.scope, record.accountId) === key && (scope !== "account" || account !== null)) restored = record;
  } else {
    removeStored();
  }
  const instance = new Instance(scope, account, key, restored);
  ports.set(instance.tab, instance.port);
  current = instance;
  return instance.tab;
}

/** Ends the tab's binding. With `close`, one best-effort close is dispatched first; nothing is awaited. */
export function endTabCoordination(options?: { close?: boolean }): void {
  const instance = current;
  current = null;
  if (instance) instance.end(options?.close === true);
  else removeStored();
}

/** The port of a handle, for the project reads client; `null` for anything this module did not create. */
export function coordinationPort(tab: TabCoordination): CoordinationPort | null {
  try { return ports.get(tab) ?? null; } catch { return null; }
}

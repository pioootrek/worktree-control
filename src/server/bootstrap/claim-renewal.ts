/**
 * The one background renewal of session-held claims (D3-4/D3-5 joint
 * cutover; sessions plan, "Claims and session closure"). Every transport that
 * renews claims in the background uses this scheduler, so the renewal rule is
 * applied in one place:
 *
 * - A claim is renewed only while `now - lastQualifyingActivityAt` is at most
 *   {@link RENEWAL_ACTIVITY_WINDOW_MS} (15 minutes). Discovery, keepalive,
 *   coordination renewal and claim renewal are not qualifying activity; the
 *   caller reports only accepted tool calls and resource reads
 *   ({@link ClaimRenewal.activity}).
 * - The requested TTL is at most 1800 seconds and never reaches past
 *   `lastQualifyingActivityAt + 45 minutes`, so an abandoned claim is free at
 *   most 45 minutes after its last qualifying activity.
 * - A tracked claim is renewed at a third of its TTL after it was tracked or
 *   last renewed, so the 15-minute window always sees at least one renewal.
 *   A newly tracked claim is first renewed no later than a third of its
 *   remaining lifetime, so a stale receipt (a replayed acquisition near its
 *   expiry) still renews in time.
 * - Tracking the same claim of the same session again (a replayed receipt)
 *   keeps its timer, its renewal in flight and its minted context; it only
 *   merges the later expiry and the later activity, so repeated replays
 *   never defer a renewal.
 *
 * The scheduler holds no authority. `renew` is the caller's: it runs
 * `claim.renew` through the operations runner under the session's current
 * authority, from the opaque context the caller minted for that session (no
 * raw handle, token or secret), and answers the new expiry or `null` on any
 * refusal. A `null`, a throw, or an answer that is not a later safe integer
 * stops tracking that claim; nothing here releases or force-releases a claim,
 * and the claim then reaches its recorded expiry.
 *
 * Bounded: at most {@link RENEWAL_MAX_TRACKED} claims, one timer per claim,
 * one renewal in flight per claim. `dispose` stops every timer and waits for
 * the renewals in flight.
 */

/** Renewal stops this long after the last qualifying activity. */
export const RENEWAL_ACTIVITY_WINDOW_MS = 15 * 60_000;
/** An abandoned claim is free at most this long after the last qualifying activity. */
export const RENEWAL_AVAILABILITY_BOUND_MS = 45 * 60_000;
/** The claim TTL bounds of the contract, in seconds. */
export const RENEWAL_TTL_MIN_SECONDS = 30;
export const RENEWAL_TTL_MAX_SECONDS = 1800;
/** The most claims one scheduler tracks. */
export const RENEWAL_MAX_TRACKED = 256;

/** One tracked claim. `Context` is opaque to the scheduler and handed back to `renew` unchanged. */
export interface ClaimRenewalEntry<Context> {
  readonly registrationId: string;
  readonly claimId: string;
  /** The holder session's key as the caller encodes it (for example its ID and generation). */
  readonly sessionId: string;
  /** The claim's current expiry, milliseconds since the epoch. */
  readonly expiresAt: number;
  /** The holder session's last qualifying activity, milliseconds since the epoch. */
  readonly lastQualifyingActivityAt: number;
  /** The TTL the caller asks for on each renewal, 30 to 1800 seconds; capped further by the availability bound. */
  readonly ttlSeconds: number;
  readonly context: Context;
}

/** What `renew` receives: the entry as currently tracked and the TTL to request now. */
export interface ClaimRenewalRequest<Context> extends ClaimRenewalEntry<Context> {
  /** The TTL to pass to `claim.renew`: the entry's, capped by the 45-minute bound at this instant. */
  readonly renewTtlSeconds: number;
}

export interface ClaimRenewalOptions<Context> {
  /** The runtime clock (milliseconds since the epoch). */
  now(): number;
  /** Runs `claim.renew` under the session's current authority; the new expiry in milliseconds, or `null` on refusal. */
  renew(request: ClaimRenewalRequest<Context>): Promise<number | null>;
  /** Timer functions; the platform's by default. Timers are unreferenced when the platform allows it. */
  setTimer?(callback: () => void, delayMs: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface ClaimRenewal<Context> {
  /**
   * Tracks a claim. Again for a claim already tracked for the same session,
   * it keeps the timer, any renewal in flight and the first context, and
   * merges only the later expiry and activity (true unless the entry is
   * malformed); for another session it replaces the entry. Otherwise false,
   * with nothing tracked, when the entry is malformed, past its renewal
   * window or expiry, the scheduler is disposed, or the bound is reached.
   */
  track(entry: ClaimRenewalEntry<Context>): boolean;
  /** Records qualifying activity of a session at `at`; activity never moves back. */
  activity(sessionId: string, at: number): void;
  /** Stops tracking one claim (an explicit release, or a claim the caller saw end). */
  untrack(registrationId: string, claimId: string): void;
  /** Stops tracking every claim of a session (close, expiry, credential invalidation). */
  endSession(sessionId: string): void;
  /** The number of tracked claims. */
  size(): number;
  /** Stops every timer, refuses new entries and waits for the renewals in flight. Idempotent. */
  dispose(): Promise<void>;
}

/**
 * The renewal decision at `now`, the rule's single source: whether to renew
 * and with which TTL. Pure.
 */
export function claimRenewalPlan(input: { now: number; lastQualifyingActivityAt: number; expiresAt: number; ttlSeconds: number }):
  | { readonly renew: false; readonly reason: "invalid" | "expired" | "inactive" }
  | { readonly renew: true; readonly ttlSeconds: number } {
  const { now, lastQualifyingActivityAt: last, expiresAt, ttlSeconds } = input;
  if (![now, last, expiresAt].every(Number.isSafeInteger) || !Number.isSafeInteger(ttlSeconds)
    || ttlSeconds < RENEWAL_TTL_MIN_SECONDS || ttlSeconds > RENEWAL_TTL_MAX_SECONDS) return { renew: false, reason: "invalid" };
  if (now >= expiresAt) return { renew: false, reason: "expired" };
  // Activity reported later than the clock is not trusted to extend anything.
  if (last > now || now - last > RENEWAL_ACTIVITY_WINDOW_MS) return { renew: false, reason: "inactive" };
  const bound = Math.floor((last + RENEWAL_AVAILABILITY_BOUND_MS - now) / 1000);
  const ttl = Math.min(ttlSeconds, RENEWAL_TTL_MAX_SECONDS, bound);
  if (ttl < RENEWAL_TTL_MIN_SECONDS) return { renew: false, reason: "inactive" };
  return { renew: true, ttlSeconds: ttl };
}

const TEXT_LIMIT = 512;
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= TEXT_LIMIT;

interface Tracked<Context> {
  entry: ClaimRenewalEntry<Context>;
  /** When the next renewal is due. */
  dueAt: number;
  timer: unknown;
  inFlight: boolean;
}

const keyOf = (registrationId: string, claimId: string) => `${registrationId}\0${claimId}`;

export function createClaimRenewal<Context>(options: ClaimRenewalOptions<Context>): ClaimRenewal<Context> {
  if (typeof options?.now !== "function" || typeof options.renew !== "function") throw new TypeError("Claim renewal needs a clock and a renewal function.");
  const now = options.now, renew = options.renew;
  const setTimer = options.setTimer ?? ((callback: () => void, delay: number) => {
    const handle = setTimeout(callback, delay);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  });
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const tracked = new Map<string, Tracked<Context>>();
  const activityOf = new Map<string, number>();
  const flights = new Set<Promise<void>>();
  let disposed = false;

  const clock = (): number => {
    const value = now();
    if (!Number.isSafeInteger(value)) throw new TypeError("The renewal clock answered no instant.");
    return value;
  };

  const drop = (key: string) => {
    const item = tracked.get(key);
    if (!item) return;
    if (item.timer !== undefined) clearTimer(item.timer);
    tracked.delete(key);
    if (![...tracked.values()].some(other => other.entry.sessionId === item.entry.sessionId)) activityOf.delete(item.entry.sessionId);
  };

  const schedule = (key: string, item: Tracked<Context>) => {
    if (item.timer !== undefined) clearTimer(item.timer);
    item.timer = undefined;
    if (disposed) return;
    let at: number;
    try { at = clock(); } catch { drop(key); return; }
    item.timer = setTimer(() => { item.timer = undefined; fire(key, item); }, Math.max(0, item.dueAt - at));
  };

  const fire = (key: string, item: Tracked<Context>) => {
    if (disposed || tracked.get(key) !== item || item.inFlight) return;
    let at: number;
    try { at = clock(); } catch { drop(key); return; }
    const last = Math.max(item.entry.lastQualifyingActivityAt, activityOf.get(item.entry.sessionId) ?? item.entry.lastQualifyingActivityAt);
    const plan = claimRenewalPlan({ now: at, lastQualifyingActivityAt: last, expiresAt: item.entry.expiresAt, ttlSeconds: item.entry.ttlSeconds });
    if (!plan.renew) { drop(key); return; }
    item.inFlight = true;
    const request: ClaimRenewalRequest<Context> = Object.freeze({ ...item.entry, lastQualifyingActivityAt: last, renewTtlSeconds: plan.ttlSeconds });
    const flight = (async () => {
      let next: unknown;
      try { next = await renew(request); } catch { next = null; }
      item.inFlight = false;
      if (tracked.get(key) !== item) return;
      if (disposed || typeof next !== "number" || !Number.isSafeInteger(next) || next < item.entry.expiresAt) { drop(key); return; }
      item.entry = Object.freeze({ ...item.entry, expiresAt: next, lastQualifyingActivityAt: Math.max(item.entry.lastQualifyingActivityAt, last) });
      let settledAt: number;
      try { settledAt = clock(); } catch { drop(key); return; }
      item.dueAt = settledAt + Math.floor(plan.ttlSeconds * 1000 / 3);
      schedule(key, item);
    })();
    flights.add(flight);
    void flight.finally(() => flights.delete(flight));
  };

  return Object.freeze({
    track(entry: ClaimRenewalEntry<Context>): boolean {
      if (disposed || !entry || !isText(entry.registrationId) || !isText(entry.claimId) || !isText(entry.sessionId)) return false;
      let at: number;
      try { at = clock(); } catch { return false; }
      const plan = claimRenewalPlan({ now: at, lastQualifyingActivityAt: entry.lastQualifyingActivityAt, expiresAt: entry.expiresAt, ttlSeconds: entry.ttlSeconds });
      const key = keyOf(entry.registrationId, entry.claimId);
      const existing = tracked.get(key);
      if (existing && existing.entry.sessionId === entry.sessionId) {
        if (!plan.renew && plan.reason === "invalid") return false;
        // A replayed receipt of the same claim: the timer, the flight and the minted context stay; later facts merge.
        const activityAt = Math.min(entry.lastQualifyingActivityAt, at);
        existing.entry = Object.freeze({
          ...existing.entry,
          expiresAt: Math.max(existing.entry.expiresAt, entry.expiresAt),
          lastQualifyingActivityAt: Math.max(existing.entry.lastQualifyingActivityAt, activityAt),
        });
        activityOf.set(entry.sessionId, Math.max(activityOf.get(entry.sessionId) ?? activityAt, activityAt));
        return true;
      }
      if (!plan.renew) return false;
      if (!existing && tracked.size >= RENEWAL_MAX_TRACKED) return false;
      drop(key);
      // A third of the TTL, and never later than a third of the remaining lifetime of a stale receipt.
      const firstDelay = Math.min(Math.floor(entry.ttlSeconds * 1000 / 3), Math.floor((entry.expiresAt - at) / 3));
      const item: Tracked<Context> = {
        entry: Object.freeze({ ...entry }), dueAt: at + firstDelay, timer: undefined, inFlight: false,
      };
      tracked.set(key, item);
      activityOf.set(entry.sessionId, Math.max(activityOf.get(entry.sessionId) ?? entry.lastQualifyingActivityAt, entry.lastQualifyingActivityAt));
      schedule(key, item);
      return true;
    },
    activity(sessionId: string, at: number): void {
      if (disposed || !isText(sessionId) || !Number.isSafeInteger(at)) return;
      if (![...tracked.values()].some(item => item.entry.sessionId === sessionId)) return;
      let current: number;
      try { current = clock(); } catch { return; }
      // Activity is never later than the clock and never moves back.
      activityOf.set(sessionId, Math.max(activityOf.get(sessionId) ?? Number.MIN_SAFE_INTEGER, Math.min(at, current)));
    },
    untrack(registrationId: string, claimId: string): void { drop(keyOf(registrationId, claimId)); },
    endSession(sessionId: string): void {
      for (const [key, item] of [...tracked]) if (item.entry.sessionId === sessionId) drop(key);
      activityOf.delete(sessionId);
    },
    size: () => tracked.size,
    async dispose(): Promise<void> {
      disposed = true;
      for (const key of [...tracked.keys()]) drop(key);
      activityOf.clear();
      while (flights.size > 0) await Promise.allSettled([...flights]);
    },
  });
}

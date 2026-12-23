import type { RegistrationView, RegistrationViews } from "@/features/projects/registry-claims";

/**
 * Renewal of the claims this session holds, driven by what the user does (D3-4): a claim is protection for someone
 * who is working, so only a significant user action may extend it, never a refresh, a poll, a visibility change or a
 * keep-alive.
 *
 * - A significant action is a click, a tap or a key press by the user (`isTrusted`); nothing the page dispatches
 *   itself counts, and a renewal's own answer is no activity, so the renewal cannot feed itself.
 * - A renewal is sent only while the last activity is at most 15 minutes old. A claim lives 30 minutes from its
 *   renewal, so a claim never outlives 45 minutes after the last activity.
 * - It is sent when the claim has 20 minutes or less left, at most one request per registration at a time. The
 *   remaining time is the later of the expiry the registry showed and the renewal this page made (30 minutes from it);
 *   a claim whose expiry is unknown and that this page never renewed counts as due.
 * - Large sets are bounded: at most `MAX_PARALLEL_RENEWALS` renewals run at once, the claims closest to expiry first; the
 *   rest wait for the same action's turn and follow as the earlier ones finish, never past the activity window. The
 *   renewal itself yields to the user's own operations (see `renewOwn`), and a burst of actions looks at the whole set
 *   at most once a second.
 * - Nothing is stored: a reopened or reloaded tab has no activity until the user acts again. The loss of the
 *   session or of the permission, a claim that changed or ended, and every refusal that cannot succeed later stop the
 *   renewal of that claim for good; a busy or unreachable controller is tried again a minute later, on an action.
 * - The explicit "Extend" action stays: it is a user action like any other, and renewing twice does no harm.
 */
export const ACTIVITY_WINDOW_MS = 15 * 60_000;
/** The lifetime a renewal grants (the contract's default and maximum TTL). */
export const CLAIM_TTL_MS = 30 * 60_000;
/** A claim is renewed once its remaining time is at most this. */
export const RENEW_WITHIN_MS = 20 * 60_000;
/** After a failure that may pass, the same claim is not asked again for this long. */
export const RETRY_AFTER_MS = 60_000;
/** Renewals sent at once: a large set is renewed a few at a time, so the user's own operations are never swamped. */
export const MAX_PARALLEL_RENEWALS = 2;
/** The whole set is looked at no more often than this while the views stay the same. */
export const CONSIDER_EVERY_MS = 1000;
/** No claim is extended beyond this long after the last activity. */
export const MAX_SINCE_ACTIVITY_MS = ACTIVITY_WINDOW_MS + CLAIM_TTL_MS;

/** Whether a renewal is due now: activity recent enough, the granted lifetime within the cap, the claim running low. */
export function renewalDue(now: number, lastActivity: number | null, expiresAt: number | null, renewedAt: number | null): boolean {
  if (lastActivity === null || now < lastActivity || now - lastActivity > ACTIVITY_WINDOW_MS) return false;
  if (now + CLAIM_TTL_MS > lastActivity + MAX_SINCE_ACTIVITY_MS) return false;
  const renewedUntil = renewedAt === null ? null : renewedAt + CLAIM_TTL_MS;
  const until = expiresAt === null ? renewedUntil : renewedUntil === null ? expiresAt : Math.max(expiresAt, renewedUntil);
  return until === null || until - now <= RENEW_WITHIN_MS;
}

export interface ClaimRenewerOptions {
  /** Sends one renewal of the registration's own claim; rejects with the failure. */
  renew: (registrationId: string) => Promise<void>;
  /** Whether the renewal of this view is allowed now (the session is live, the permission is held, the project is not archived). */
  allowed: (view: RegistrationView) => boolean;
  /** Whether a failure ends the renewal of that claim. */
  stops: (error: unknown) => boolean;
  now?: () => number;
}

/** What was learned about one claim of a registration: which claim it was, and when. */
interface Stamp { claimId: string; at: number }

export class ClaimRenewer {
  readonly #options: ClaimRenewerOptions;
  readonly #now: () => number;
  #views: RegistrationViews = new Map();
  #lastActivity: number | null = null;
  #lastConsidered = Number.NEGATIVE_INFINITY;
  #stopped = false;
  /** Claims that were due at the last action and wait for a free slot. */
  readonly #waiting = new Set<string>();
  /** Registrations with a request on, with the claim it renews (empty when the registry did not name it). */
  readonly #inFlight = new Map<string, string>();
  /** Registrations whose renewal ended, with the claim it ended for. */
  readonly #blocked = new Map<string, string>();
  readonly #renewedAt = new Map<string, Stamp>();
  readonly #retryAt = new Map<string, Stamp>();
  /**
   * Counts how often what was learned about a registration was dropped because its claim changed. A reply that was
   * asked for before that is stale and teaches nothing about the claim that follows.
   */
  readonly #epoch = new Map<string, number>();

  constructor(options: ClaimRenewerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /**
   * The registry's current views. What was learned about a claim that is gone, no longer own or replaced by another
   * claim is dropped, so it never suppresses the one that follows; a reply still on its way for the old claim is ignored.
   */
  setViews(views: RegistrationViews): void {
    this.#views = views;
    this.#lastConsidered = Number.NEGATIVE_INFINITY;
    const ids = new Set([...this.#blocked.keys(), ...this.#renewedAt.keys(), ...this.#retryAt.keys(), ...this.#inFlight.keys()]);
    for (const id of ids) {
      const view = views.get(id);
      const known = view?.own?.claimId;
      const gone = view === undefined || view.relation !== "own";
      // A claim whose ID was not known when it was learned about is not told apart from the one that follows it.
      const replaced = (claimId: string | undefined) => known !== undefined && claimId !== undefined && claimId !== "" && claimId !== known;
      // A refusal of a claim with no known ID is let go as soon as the ID is known.
      const blocked = this.#blocked.get(id);
      if (gone || (blocked !== undefined && known !== undefined && blocked !== known) || replaced(this.#renewedAt.get(id)?.claimId)
        || replaced(this.#retryAt.get(id)?.claimId) || replaced(this.#inFlight.get(id))) this.#forget(id);
    }
    for (const id of this.#waiting) if (views.get(id)?.relation !== "own") this.#waiting.delete(id);
  }

  #forget(id: string): void {
    this.#blocked.delete(id);
    this.#renewedAt.delete(id);
    this.#retryAt.delete(id);
    this.#epoch.set(id, (this.#epoch.get(id) ?? 0) + 1);
  }

  /** One significant user action. Records it and renews what is due. */
  activity(): void {
    if (this.#stopped) return;
    this.#lastActivity = this.#now();
    this.#consider();
  }

  /** The renewer ends for good: the session or the page is gone. */
  stop(): void {
    this.#stopped = true;
    this.#inFlight.clear();
    this.#waiting.clear();
  }

  #due(view: RegistrationView, now: number): boolean {
    const id = view.registrationId;
    if (view.relation !== "own" || this.#blocked.has(id) || !this.#options.allowed(view)) return false;
    if ((this.#retryAt.get(id)?.at ?? 0) > now) return false;
    const expiresAt = view.own ? Date.parse(view.own.expiresAt) : Number.NaN;
    return renewalDue(now, this.#lastActivity, Number.isNaN(expiresAt) ? null : expiresAt, this.#renewedAt.get(id)?.at ?? null);
  }

  /** Whether a retry time passed since the set was last looked at: that claim is eligible again and must not wait for the pace. */
  #retryElapsed(now: number): boolean {
    for (const { at } of this.#retryAt.values()) if (at > this.#lastConsidered && at <= now) return true;
    return false;
  }

  /** The claims due now that no request is on, the nearest expiry first; at most what free slots can take. */
  #consider(): void {
    const now = this.#now();
    // The whole set is looked at once a second at most, however many claims wait; only a retry that just came due is let through.
    if (now - this.#lastConsidered < CONSIDER_EVERY_MS && !this.#retryElapsed(now)) return;
    this.#lastConsidered = now;
    const due: { view: RegistrationView; expires: number }[] = [];
    for (const view of this.#views.values()) {
      if (this.#inFlight.has(view.registrationId) || !this.#due(view, now)) continue;
      const expires = view.own ? Date.parse(view.own.expiresAt) : Number.NaN;
      due.push({ view, expires: Number.isNaN(expires) ? Number.NEGATIVE_INFINITY : expires });
    }
    due.sort((a, b) => a.expires - b.expires);
    this.#waiting.clear();
    for (const { view } of due) {
      if (this.#inFlight.size < MAX_PARALLEL_RENEWALS) void this.#renew(view);
      else this.#waiting.add(view.registrationId);
    }
  }

  /** A slot freed: the waiting claims of the same action follow, if they are still due. */
  #next(): void {
    if (this.#stopped || this.#waiting.size === 0) return;
    const now = this.#now();
    for (const id of [...this.#waiting]) {
      if (this.#inFlight.size >= MAX_PARALLEL_RENEWALS) return;
      this.#waiting.delete(id);
      const view = this.#views.get(id);
      if (view !== undefined && !this.#inFlight.has(id) && this.#due(view, now)) void this.#renew(view);
    }
  }

  async #renew(view: RegistrationView): Promise<void> {
    const id = view.registrationId;
    const claimId = view.own?.claimId ?? "";
    const epoch = this.#epoch.get(id) ?? 0;
    this.#inFlight.set(id, claimId);
    try {
      await this.#options.renew(id);
      if (this.#stopped || (this.#epoch.get(id) ?? 0) !== epoch) return;
      this.#renewedAt.set(id, { claimId, at: this.#now() });
      this.#retryAt.delete(id);
    } catch (error) {
      if (this.#stopped || (this.#epoch.get(id) ?? 0) !== epoch) return;
      if (this.#options.stops(error)) this.#blocked.set(id, claimId);
      else this.#retryAt.set(id, { claimId, at: this.#now() + RETRY_AFTER_MS });
    } finally {
      this.#inFlight.delete(id);
      this.#next();
    }
  }
}

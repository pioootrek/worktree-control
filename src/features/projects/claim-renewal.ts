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

export class ClaimRenewer {
  readonly #options: ClaimRenewerOptions;
  readonly #now: () => number;
  #views: RegistrationViews = new Map();
  #lastActivity: number | null = null;
  #stopped = false;
  readonly #inFlight = new Set<string>();
  /** Registrations whose renewal ended, with the claim it ended for. */
  readonly #blocked = new Map<string, string>();
  readonly #renewedAt = new Map<string, number>();
  readonly #retryAt = new Map<string, number>();

  constructor(options: ClaimRenewerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** The registry's current views. A claim that is no longer own, or another claim, forgets what was known of it. */
  setViews(views: RegistrationViews): void {
    this.#views = views;
    for (const map of [this.#blocked, this.#renewedAt, this.#retryAt] as const) {
      for (const id of map.keys()) {
        const view = views.get(id);
        if (view === undefined || view.relation !== "own") map.delete(id);
      }
    }
    for (const [id, claim] of this.#blocked) {
      const known = views.get(id)?.own?.claimId;
      if (known !== undefined && known !== claim) this.#blocked.delete(id);
    }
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
  }

  #consider(): void {
    const now = this.#now();
    for (const view of this.#views.values()) {
      const id = view.registrationId;
      if (view.relation !== "own" || this.#inFlight.has(id) || this.#blocked.has(id) || !this.#options.allowed(view)) continue;
      if ((this.#retryAt.get(id) ?? 0) > now) continue;
      const expiresAt = view.own ? Date.parse(view.own.expiresAt) : Number.NaN;
      if (!renewalDue(now, this.#lastActivity, Number.isNaN(expiresAt) ? null : expiresAt, this.#renewedAt.get(id) ?? null)) continue;
      void this.#renew(view);
    }
  }

  async #renew(view: RegistrationView): Promise<void> {
    const id = view.registrationId;
    this.#inFlight.add(id);
    try {
      await this.#options.renew(id);
      if (this.#stopped) return;
      this.#renewedAt.set(id, this.#now());
      this.#retryAt.delete(id);
    } catch (error) {
      if (this.#stopped) return;
      if (this.#options.stops(error)) this.#blocked.set(id, view.own?.claimId ?? "");
      else this.#retryAt.set(id, this.#now() + RETRY_AFTER_MS);
    } finally {
      this.#inFlight.delete(id);
    }
  }
}

/**
 * Rate limiter for MCP initialize attempts (docs/auth-phase-p-sessions-plan.md,
 * D1c). Every attempt is charged to two buckets: its budget owner (a trusted,
 * stable account ID, or `null` for the installation actor in token/open mode)
 * and one global bucket. An attempt is admitted only when both have budget,
 * and then both are charged at once. There is no refund: an admitted attempt
 * keeps its cost even when SDK construction, persistence or delivery fails
 * later. A denied attempt charges nothing, so an owner that keeps retrying
 * while denied cannot drain the global bucket that other owners use.
 *
 * Each bucket uses the generic cell-rate algorithm on integer milliseconds:
 * its only state is the theoretical arrival time `tat`. The bucket is full
 * when `tat <= now`. Admitting adds one refill interval to `tat`, and an
 * attempt fits while `tat` stays within `burst * refillMs` of `now`.
 *
 * The caller supplies the time on every call; the limiter owns no timer. It
 * uses the highest reading seen so far: a reading behind it counts as that
 * reading, so neither a step back nor any oscillation refills a bucket.
 * After a step back, refill stays frozen until the clock passes the old mark;
 * a denial still carries a bounded positive Retry-After. No forward step can
 * grant more than a full bucket.
 *
 * The owner map is bounded. When a new owner arrives at the cap, idle owners
 * whose buckets are full are dropped (nothing is lost, since a dropped owner
 * returns with a full bucket). Owners that still have charged attempts are
 * never evicted; if none can be dropped, the new owner is refused.
 *
 * Diagnostics expose counts and the configured limits only, never an
 * account ID.
 */

export interface McpInitializeBucketLimits {
  /** Attempts admitted at once from a full bucket. */
  burst: number;
  /** Milliseconds to regain one attempt. */
  refillMs: number;
}

export interface McpInitializeLimits {
  owner: McpInitializeBucketLimits;
  global: McpInitializeBucketLimits;
  /** Account buckets retained at most. The installation bucket is held separately. */
  maxOwners: number;
}

export type McpInitializeDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface McpInitializeLimiterDiagnostics {
  trackedOwners: number;
  maxOwners: number;
}

export const defaultMcpInitializeLimits: Readonly<McpInitializeLimits> = Object.freeze({
  owner: Object.freeze({ burst: 8, refillMs: 10_000 }),
  global: Object.freeze({ burst: 16, refillMs: 5_000 }),
  maxOwners: 256,
});

/** Longest account ID accepted. Stable IDs are short; this only bounds memory. */
const MAX_ACCOUNT_ID_LENGTH = 256;
/** Largest per-bucket setting, so that `tat` arithmetic stays exact. */
const MAX_LIMIT = 1_000_000_000;
/** Upper bound for the burst window times its interval, in milliseconds. */
const MAX_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;

interface Bucket {
  tat: number;
}

class CellRate {
  readonly windowMs: number;

  constructor(readonly limits: McpInitializeBucketLimits) {
    this.windowMs = limits.burst * limits.refillMs;
  }

  /** Milliseconds until one more attempt fits, or 0 when it fits now. */
  waitMs(bucket: Bucket | undefined, now: number): number {
    const next = Math.max(bucket?.tat ?? now, now) + this.limits.refillMs;
    return Math.max(0, next - now - this.windowMs);
  }

  charge(bucket: Bucket, now: number): void {
    bucket.tat = Math.max(bucket.tat, now) + this.limits.refillMs;
  }

  full(bucket: Bucket, now: number): boolean {
    return bucket.tat <= now;
  }
}

export class McpInitializeLimiter {
  private readonly ownerRate: CellRate;
  private readonly globalRate: CellRate;
  private readonly maxOwners: number;
  private readonly maxRetryMs: number;
  private readonly maxTime: number;
  private readonly owners = new Map<string, Bucket>();
  private installation: Bucket | undefined;
  private global: Bucket | undefined;
  /** Highest time seen, saturated below the safe-integer limit. */
  private latest = 0;

  constructor(limits: McpInitializeLimits = defaultMcpInitializeLimits) {
    const owner = validBucket(limits.owner, "owner");
    const global = validBucket(limits.global, "global");
    if (!Number.isSafeInteger(limits.maxOwners) || limits.maxOwners <= 0 || limits.maxOwners > MAX_LIMIT) {
      throw new Error("MCP initialize limit maxOwners must be a positive integer.");
    }
    this.ownerRate = new CellRate(owner);
    this.globalRate = new CellRate(global);
    this.maxOwners = limits.maxOwners;
    // No wait can exceed one full window: an owner's `tat` never runs further
    // ahead of now than that, and a cap refusal waits for the soonest owner.
    this.maxRetryMs = Math.max(this.ownerRate.windowMs, this.globalRate.windowMs);
    this.maxTime = Number.MAX_SAFE_INTEGER - 4 * MAX_WINDOW_MS;
  }

  /**
   * Decide one initialize attempt at epoch milliseconds `now`. An admitted
   * attempt is charged irreversibly. Throws without echoing its input when the
   * account ID or time is malformed; callers pass only authenticated values.
   */
  take(accountId: string | null, now: number): McpInitializeDecision {
    if (accountId !== null && (typeof accountId !== "string" || accountId.length === 0 || accountId.length > MAX_ACCOUNT_ID_LENGTH)) {
      throw new TypeError("MCP initialize limiter requires a non-empty bounded account ID or null.");
    }
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new TypeError("MCP initialize limiter requires a non-negative integer time in milliseconds.");
    }
    // At the saturation bound buckets stop refilling instead of overflowing.
    const at = (this.latest = Math.max(this.latest, Math.min(now, this.maxTime)));

    const existing = accountId === null ? this.installation : this.owners.get(accountId);
    let waitMs = Math.max(this.ownerRate.waitMs(existing, at), this.globalRate.waitMs(this.global, at));
    const needsSlot = accountId !== null && existing === undefined;
    if (needsSlot && this.owners.size >= this.maxOwners) {
      this.reclaim(at);
      if (this.owners.size >= this.maxOwners) waitMs = Math.max(waitMs, this.soonestFullMs(at));
    }
    if (waitMs > 0) return { allowed: false, retryAfterSeconds: this.retryAfterSeconds(waitMs) };

    let bucket = existing;
    if (!bucket) {
      bucket = { tat: at };
      if (accountId === null) this.installation = bucket;
      else this.owners.set(accountId, bucket);
    }
    this.global ??= { tat: at };
    this.ownerRate.charge(bucket, at);
    this.globalRate.charge(this.global, at);
    return { allowed: true };
  }

  diagnostics(): McpInitializeLimiterDiagnostics {
    return { trackedOwners: this.owners.size, maxOwners: this.maxOwners };
  }

  /**
   * The configured limits, as a frozen copy. A pure read: it takes no time,
   * charges nothing and moves no clock mark.
   */
  limits(): Readonly<McpInitializeLimits> {
    const bucket = (rate: CellRate) => Object.freeze({ burst: rate.limits.burst, refillMs: rate.limits.refillMs });
    return Object.freeze({ owner: bucket(this.ownerRate), global: bucket(this.globalRate), maxOwners: this.maxOwners });
  }

  /** Drop owners whose buckets are full. Bounded by `maxOwners`. */
  private reclaim(at: number): void {
    for (const [key, bucket] of this.owners) {
      if (this.ownerRate.full(bucket, at)) this.owners.delete(key);
    }
  }

  /** Milliseconds until the first retained owner becomes reclaimable. */
  private soonestFullMs(at: number): number {
    let soonest = this.maxRetryMs;
    for (const bucket of this.owners.values()) soonest = Math.min(soonest, bucket.tat - at);
    return Math.max(1, soonest);
  }

  private retryAfterSeconds(waitMs: number): number {
    const bounded = Math.min(Math.max(waitMs, 1), this.maxRetryMs);
    return Math.max(1, Math.ceil(bounded / 1000));
  }
}

function validBucket(limits: McpInitializeBucketLimits, name: string): McpInitializeBucketLimits {
  const { burst, refillMs } = limits;
  for (const [key, value] of [["burst", burst], ["refillMs", refillMs]] as const) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_LIMIT) {
      throw new Error(`MCP initialize limit ${name}.${key} must be a positive integer.`);
    }
  }
  if (burst * refillMs > MAX_WINDOW_MS) throw new Error(`MCP initialize limit ${name} window is too long.`);
  return { burst, refillMs };
}

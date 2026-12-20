import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";

/**
 * The strict projection of a shared MCP budget reading (D1c-3), applied where
 * the operations runtime takes the budget's answer and again where the MCP
 * server takes the runtime's. Either a fresh plain reading with exactly the
 * contract's fields, or `null`: a value of any other shape is unavailable,
 * never repaired, filtered or passed through.
 *
 * Only own enumerable data properties of plain objects (prototype
 * `Object.prototype` or `null`) with exactly the allowlisted keys are read; an
 * accessor is rejected without being invoked, and an extra key such as an
 * identifier or `toJSON` rejects the whole reading. Values are checked, not
 * coerced: `observedAt` a canonical UTC instant, counts safe nonnegative
 * integers, configured bounds safe positive integers, and the slot identity,
 * owner, unused-age and limiter relations of the contract. Counts above the
 * configured bounds stay honest readings; no bound is assumed here.
 *
 * A native promise (an asynchronous answer) is `null` with its rejection
 * handled. Never throws, invokes no accessor or method of the value (a
 * proxy's traps aside) and keeps no reference to it.
 */
export function projectCoordinationDiagnostics(value: unknown): McpCoordinationDiagnostics | null {
  try {
    if (value instanceof Promise) {
      void Promise.prototype.then.call(value, undefined, () => undefined);
      return null;
    }
    const top = fieldsOf(value, TOP), limiter = fieldsOf(top?.limiter, LIMITER), attempts = fieldsOf(top?.attempts, ATTEMPTS);
    if (!top || !limiter || !attempts) return null;
    const observedAt = instantOf(top.observedAt);
    const held = numbersOf(top, HELD, countOf), bounds = numbersOf(top, BOUNDS, positiveOf);
    const tracked = countOf(limiter.trackedOwners), rate = numbersOf(limiter, RATE, positiveOf), decided = numbersOf(attempts, ATTEMPTS, countOf);
    const age = top.oldestUnusedSeconds === null ? null : countOf(top.oldestUnusedSeconds);
    if (observedAt === null || !held || !bounds || tracked === null || !rate || !decided || (age === null && top.oldestUnusedSeconds !== null)) return null;
    const sum = held.legacy + held.pending + held.live + held.draining;
    if (!Number.isSafeInteger(sum) || sum !== held.slots) return null;
    if (held.largestOwnerSlots > held.slots || (held.slots === 0) !== (held.largestOwnerSlots === 0)) return null;
    if (held.unused > held.live || (held.unused === 0) !== (age === null)) return null;
    if (tracked > rate.maxOwners) return null;
    return {
      observedAt,
      slots: held.slots, limit: bounds.limit, ownerLimit: bounds.ownerLimit, largestOwnerSlots: held.largestOwnerSlots,
      legacy: held.legacy, pending: held.pending, live: held.live, unused: held.unused, draining: held.draining,
      oldestUnusedSeconds: age, firstUseSeconds: bounds.firstUseSeconds,
      limiter: {
        trackedOwners: tracked, maxOwners: rate.maxOwners, ownerBurst: rate.ownerBurst, ownerRefillMs: rate.ownerRefillMs,
        globalBurst: rate.globalBurst, globalRefillMs: rate.globalRefillMs,
      },
      attempts: { admitted: decided.admitted, rateRefused: decided.rateRefused, ownerRefused: decided.ownerRefused, globalRefused: decided.globalRefused },
    };
  } catch {
    return null;
  }
}

type Reading = McpCoordinationDiagnostics;
const HELD = ["slots", "largestOwnerSlots", "legacy", "pending", "live", "unused", "draining"] as const satisfies ReadonlyArray<keyof Reading>;
const BOUNDS = ["limit", "ownerLimit", "firstUseSeconds"] as const satisfies ReadonlyArray<keyof Reading>;
const TOP = [...HELD, ...BOUNDS, "observedAt", "oldestUnusedSeconds", "limiter", "attempts"] as const satisfies ReadonlyArray<keyof Reading>;
const RATE = ["maxOwners", "ownerBurst", "ownerRefillMs", "globalBurst", "globalRefillMs"] as const satisfies ReadonlyArray<keyof Reading["limiter"]>;
const LIMITER = ["trackedOwners", ...RATE] as const satisfies ReadonlyArray<keyof Reading["limiter"]>;
const ATTEMPTS = ["admitted", "rateRefused", "ownerRefused", "globalRefused"] as const satisfies ReadonlyArray<keyof Reading["attempts"]>;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** The values of a plain object's own enumerable data properties, exactly `keys`; `null` for any other shape. */
function fieldsOf<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  if (Reflect.ownKeys(value).length !== keys.length) return null;
  const fields = Object.create(null) as Record<K, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return null;
    fields[key] = descriptor.value;
  }
  return fields;
}

/** Each of `keys` checked by `check`; `null` when any is invalid. */
function numbersOf<K extends string>(fields: Record<string, unknown>, keys: readonly K[], check: (value: unknown) => number | null): Record<K, number> | null {
  const numbers = Object.create(null) as Record<K, number>;
  for (const key of keys) {
    const checked = check(fields[key]);
    if (checked === null) return null;
    numbers[key] = checked;
  }
  return numbers;
}

/** A safe nonnegative integer (negative zero as zero), or `null`. */
function countOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value + 0 : null;
}

/** A safe positive integer, or `null`. */
function positiveOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A canonical `toISOString` UTC instant, or `null`. */
function instantOf(value: unknown): string | null {
  if (typeof value !== "string" || !INSTANT.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && new Date(at).toISOString() === value ? value : null;
}

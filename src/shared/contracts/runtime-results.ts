import { isClaimInstant, isClaimWorktreePath } from "./claims";
import {
  isRuntimeOperationId, parseRuntimeInput, runtimeActionOf,
  type RuntimeAction, type RuntimeInput, type RuntimeMutationId, type RuntimeOperationId,
} from "./runtime-operations";

/**
 * Decoders of the six runtime operation results (D3-5), for the controller's
 * release projection and the browser and CLI clients. Browser-safe: it
 * imports only the shared claim and runtime input contracts.
 *
 * - `runtimeResultOf(operation, value)` checks the shape alone and returns a
 *   fresh copy built field by field.
 * - `parseRuntimeResult(operation, input, value)` also requires agreement with
 *   the request (`input`, parsed again here): the requested registration and
 *   the operation's own action.
 *
 * Every value is read through own data properties only, each once; an
 * accessor, an inherited field, a symbol or an extra key is refused. A shape
 * fault is `malformed_result`, a disagreement with the request
 * `mismatched_result`, both a `RuntimeResultError`; nothing of the value
 * reaches the error.
 *
 * A receipt names what happened to the managed server and the capacity it
 * occupies. Never part of a result: a claim, claim ID or slot version, the
 * holder or anything of a session, an owner, a pid, logs, the launch command,
 * environment values or technical failure details. `error` carries a safe
 * code only; the client owns its wording.
 */

export type RuntimePhaseValue = "stopped" | "starting" | "running" | "stopping" | "failed";
export const runtimePhases: readonly RuntimePhaseValue[] = Object.freeze(["stopped", "starting", "running", "stopping", "failed"] as const);
export type RuntimeOutcome = "completed" | "noop" | "failed";
const OUTCOMES: readonly unknown[] = Object.freeze(["completed", "noop", "failed"]);
const ACTIONS: readonly unknown[] = Object.freeze(["start", "restart", "stop", "switch", "force_stop"]);

/** A safe error code: lower case words joined by underscores, at most 64 characters. */
export const RUNTIME_ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;
/** The longest resource history a metrics item carries. */
export const RUNTIME_METRICS_HISTORY_MAX = 120;
export type RuntimeMetricsStatus = "idle" | "available" | "stale" | "unavailable" | "unsupported";
const METRICS_STATUSES: readonly unknown[] = Object.freeze(["idle", "available", "stale", "unavailable", "unsupported"]);

/** The receipt of every runtime mutation. */
export interface RuntimeReceipt {
  registrationId: string;
  action: RuntimeAction;
  outcome: RuntimeOutcome;
  /** Present exactly when `outcome` is `failed`. */
  error: { code: string } | null;
  runtime: { phase: RuntimePhaseValue; worktreePath: string | null; startedAt: string | null };
  occupiesCapacity: boolean;
  capacity: { enabled: boolean; limit: number | null; used: number; available: number | null };
}

export interface RuntimeMetricsSample {
  status: RuntimeMetricsStatus;
  currentRssBytes: number | null;
  peakRssBytes: number | null;
  cpuPercent: number | null;
  processCount: number | null;
  sampledAt: string | null;
  sampleAgeSeconds: number | null;
  warningThresholdBytes: number | null;
  history: { sampledAt: string; rssBytes: number }[];
}
export interface RuntimeMetricsItem { registrationId: string; resources: RuntimeMetricsSample }
export interface RuntimeMetricsResult { items: RuntimeMetricsItem[]; nextCursor: string | null }

/** Result of each operation, keyed by full operation ID. */
export type RuntimeResults = { [K in RuntimeMutationId]: RuntimeReceipt } & { "runtime.metrics": RuntimeMetricsResult };

const RECEIPT_KEYS = Object.freeze(["registrationId", "action", "outcome", "error", "runtime", "occupiesCapacity", "capacity"] as const);
/** The exact top-level keys of each result, in release order. */
export const runtimeResultKeys = Object.freeze({
  "runtime.start": RECEIPT_KEYS,
  "runtime.restart": RECEIPT_KEYS,
  "runtime.stop": RECEIPT_KEYS,
  "runtime.switch": RECEIPT_KEYS,
  "runtime.force_stop": RECEIPT_KEYS,
  "runtime.metrics": Object.freeze(["items", "nextCursor"] as const),
}) satisfies { readonly [N in RuntimeOperationId]: readonly (keyof RuntimeResults[N])[] };

const RUNTIME_KEYS = Object.freeze(["phase", "worktreePath", "startedAt"] as const);
const CAPACITY_KEYS = Object.freeze(["enabled", "limit", "used", "available"] as const);
const METRICS_ITEM_KEYS = Object.freeze(["registrationId", "resources"] as const);
const SAMPLE_KEYS = Object.freeze([
  "status", "currentRssBytes", "peakRssBytes", "cpuPercent", "processCount", "sampledAt", "sampleAgeSeconds", "warningThresholdBytes", "history",
] as const);
const POINT_KEYS = Object.freeze(["sampledAt", "rssBytes"] as const);
/** Items of one metrics page: the input's maximum limit. */
const METRICS_ITEMS_MAX = 100;
const CURSOR_MAX = 512;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;

export type RuntimeResultFault = "malformed_result" | "mismatched_result";

/** A refused runtime result. Carries only its fault, never the value. */
export class RuntimeResultError extends Error {
  readonly reason: RuntimeResultFault;
  constructor(reason: RuntimeResultFault) {
    super(reason);
    this.name = "RuntimeResultError";
    this.reason = reason;
  }
}

const malformed = () => new RuntimeResultError("malformed_result");
function ensure(condition: boolean): void {
  if (!condition) throw malformed();
}

/** The own data properties of a plain record when its keys are exactly `keys`; otherwise `malformed_result`. */
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  ensure(typeof value === "object" && value !== null && !Array.isArray(value));
  const source = value as object;
  const prototype: unknown = Object.getPrototypeOf(source);
  ensure(prototype === Object.prototype || prototype === null);
  const own = Reflect.ownKeys(source);
  ensure(own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key)));
  const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    ensure(!!descriptor && "value" in descriptor && descriptor.enumerable === true);
    record[key] = descriptor!.value;
  }
  return record;
}

/** The items of a plain array, each read once through its own data property; at most `max`. */
function items(value: unknown, max: number): unknown[] {
  ensure(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype);
  const array = value as unknown[];
  const length = Object.getOwnPropertyDescriptor(array, "length")?.value as unknown;
  ensure(Number.isSafeInteger(length) && (length as number) <= max);
  ensure(Reflect.ownKeys(array).length === (length as number) + 1);
  const copy: unknown[] = [];
  for (let index = 0; index < (length as number); index++) {
    const descriptor = Object.getOwnPropertyDescriptor(array, String(index));
    ensure(!!descriptor && "value" in descriptor && descriptor.enumerable === true);
    copy.push(descriptor!.value);
  }
  return copy;
}

const registrationIdOf = (value: unknown): string => { ensure(typeof value === "string" && ID_PATTERN.test(value)); return value as string; };
const count = (value: unknown): number => { ensure(Number.isSafeInteger(value) && (value as number) >= 0); return value as number; };
const nullableCount = (value: unknown): number | null => (value === null ? null : count(value));
const nullableNumber = (value: unknown): number | null => {
  if (value === null) return null;
  ensure(typeof value === "number" && Number.isFinite(value) && value >= 0);
  return value as number;
};

/** Canonical ISO 8601 text of an instant of the claim time domain (`Date.prototype.toISOString`). */
function instantOf(value: unknown): string {
  ensure(typeof value === "string" && value.length === 24);
  const time = Date.parse(value as string);
  ensure(isClaimInstant(time));
  ensure(new Date(time).toISOString() === value);
  return value as string;
}
const nullableInstant = (value: unknown): string | null => (value === null ? null : instantOf(value));

function receipt(value: unknown): RuntimeReceipt {
  const raw = exact(value, RECEIPT_KEYS);
  ensure(ACTIONS.includes(raw.action) && OUTCOMES.includes(raw.outcome));
  const outcome = raw.outcome as RuntimeOutcome;
  let error: RuntimeReceipt["error"] = null;
  if (outcome === "failed") {
    const failure = exact(raw.error, ["code"]);
    ensure(typeof failure.code === "string" && RUNTIME_ERROR_CODE.test(failure.code));
    error = { code: failure.code as string };
  } else ensure(raw.error === null);
  const runtime = exact(raw.runtime, RUNTIME_KEYS);
  ensure(runtimePhases.includes(runtime.phase as RuntimePhaseValue));
  ensure(runtime.worktreePath === null || isClaimWorktreePath(runtime.worktreePath));
  const capacity = exact(raw.capacity, CAPACITY_KEYS);
  ensure(typeof capacity.enabled === "boolean" && typeof raw.occupiesCapacity === "boolean");
  return {
    registrationId: registrationIdOf(raw.registrationId),
    action: raw.action as RuntimeAction,
    outcome,
    error,
    runtime: { phase: runtime.phase as RuntimePhaseValue, worktreePath: runtime.worktreePath as string | null, startedAt: nullableInstant(runtime.startedAt) },
    occupiesCapacity: raw.occupiesCapacity as boolean,
    capacity: { enabled: capacity.enabled as boolean, limit: nullableCount(capacity.limit), used: count(capacity.used), available: nullableCount(capacity.available) },
  };
}

function sample(value: unknown): RuntimeMetricsSample {
  const raw = exact(value, SAMPLE_KEYS);
  ensure(METRICS_STATUSES.includes(raw.status));
  const history = items(raw.history, RUNTIME_METRICS_HISTORY_MAX).map(point => {
    const entry = exact(point, POINT_KEYS);
    return { sampledAt: instantOf(entry.sampledAt), rssBytes: count(entry.rssBytes) };
  });
  const cpu = nullableNumber(raw.cpuPercent);
  return {
    status: raw.status as RuntimeMetricsStatus,
    currentRssBytes: nullableCount(raw.currentRssBytes),
    peakRssBytes: nullableCount(raw.peakRssBytes),
    cpuPercent: cpu,
    processCount: nullableCount(raw.processCount),
    sampledAt: nullableInstant(raw.sampledAt),
    sampleAgeSeconds: nullableNumber(raw.sampleAgeSeconds),
    warningThresholdBytes: nullableCount(raw.warningThresholdBytes),
    history,
  };
}

/** The shape-checked fresh copy of one metrics sample; `RuntimeResultError` otherwise. For the controller's own projection. */
export function runtimeMetricsSampleOf(value: unknown): RuntimeMetricsSample {
  return sample(value);
}

function metrics(value: unknown): RuntimeMetricsResult {
  const raw = exact(value, runtimeResultKeys["runtime.metrics"]);
  const list = items(raw.items, METRICS_ITEMS_MAX).map(item => {
    const entry = exact(item, METRICS_ITEM_KEYS);
    return { registrationId: registrationIdOf(entry.registrationId), resources: sample(entry.resources) };
  });
  ensure(new Set(list.map(item => item.registrationId)).size === list.length);
  const cursor = raw.nextCursor;
  ensure(cursor === null || (typeof cursor === "string" && cursor.length >= 1 && cursor.length <= CURSOR_MAX && !CONTROL.test(cursor)));
  return { items: list, nextCursor: cursor as string | null };
}

/**
 * The shape-checked fresh copy of a success `value` of `operation`. Throws
 * `RuntimeResultError` (`malformed_result`) for anything else, an unknown
 * operation included. A receipt must name the operation's own action.
 */
export function runtimeResultOf<N extends RuntimeOperationId>(operation: N, value: unknown): RuntimeResults[N] {
  if (!isRuntimeOperationId(operation)) throw malformed();
  if (operation === "runtime.metrics") return metrics(value) as RuntimeResults[N];
  const result = receipt(value);
  ensure(result.action === runtimeActionOf[operation as RuntimeMutationId]);
  return result as RuntimeResults[N];
}

/**
 * The checked fresh copy of a success `value` of `operation` for the request
 * `input`: a receipt names the requested registration. Throws
 * `RuntimeResultError` for a refused result and the plain `Error` of
 * `parseRuntimeInput` for an input that does not parse or an unknown
 * operation.
 */
export function parseRuntimeResult<N extends RuntimeOperationId>(operation: N, input: RuntimeInput<N>, value: unknown): RuntimeResults[N] {
  // Parsing again also refuses an unknown operation, before the value is looked at.
  const request = parseRuntimeInput(operation, input) as Record<string, unknown>;
  const result = runtimeResultOf(operation, value);
  if (operation !== "runtime.metrics" && (result as RuntimeReceipt).registrationId !== request.registrationId) {
    throw new RuntimeResultError("mismatched_result");
  }
  return result;
}

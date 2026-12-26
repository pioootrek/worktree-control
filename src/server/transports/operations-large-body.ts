import { configurationLargeReads, configurationValueWrites } from "@/shared/contracts/configuration-limits";
/**
 * The local budget of large operations requests (D3-2c). A request of an
 * operation whose request or response allowance exceeds the ordinary ones
 * holds one of `OPERATIONS_LARGE_REQUESTS` slots for its whole lifetime. The
 * slots belong to one runtime object, the value bootstrap passes to every
 * listener, so API, unix and MCP share them; another runtime object, such as
 * a test fixture, has its own. Nothing here is persisted or crosses a process.
 */

/** Large requests one runtime object admits at once, across all its listeners. */
export const OPERATIONS_LARGE_REQUESTS = 2;

/**
 * The largest body any listener reads without a large slot: the ordinary
 * 256 KiB operation allowance plus the 4 KiB MCP envelope. A reader that
 * cannot name the operation before the body (MCP) asks for a slot once its
 * declared or streamed body exceeds this, before retaining more.
 */
export const OPERATIONS_LARGE_BODY_BYTES = (256 + 4) * 1024;

/**
 * The operations that always take a large slot, by exact ID: an upload or
 * manifest above the ordinary request allowance, or a download, listing or metrics page
 * above the ordinary response allowance. `worker.report` is one on the worker
 * listener alone, which is the only one that serves it.
 */
export const OPERATIONS_LARGE_OPERATIONS: readonly string[] = Object.freeze([
  ...configurationLargeReads, ...configurationValueWrites,
  "knowledge.attachment", "knowledge.attachments", "knowledge.check_attachment_batch", "knowledge.create_attachment", "runtime.metrics", "test_run.history_list",
  "backup.overview", "user_backup.artifact", "user_backup.overview", "remote_verification.get_logs", "worker.report",
]);
const LARGE = new Set(OPERATIONS_LARGE_OPERATIONS);

/** Whether `operation` is exactly one of the large operations; any other value, inherited names included, is not. */
export function isLargeOperation(operation: unknown): boolean {
  return typeof operation === "string" && LARGE.has(operation);
}

/** Slots held per runtime object. An object without an entry holds none. */
const held = new WeakMap<object, number>();

/**
 * Takes one large slot of `runtime`, or returns `null` when all are held.
 * The returned release is synchronous, idempotent and never throws; only its
 * first call gives the slot back.
 */
export function acquireLargeOperation(runtime: object): (() => void) | null {
  const current = held.get(runtime) ?? 0;
  if (current >= OPERATIONS_LARGE_REQUESTS) return null;
  held.set(runtime, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (held.get(runtime) ?? 1) - 1;
    if (remaining > 0) held.set(runtime, remaining); else held.delete(runtime);
  };
}

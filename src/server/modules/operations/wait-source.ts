import { createHash } from "node:crypto";
import type { CurrentAuthority } from "./authentication-context";
import { durablePrincipal } from "./decide";
import { absorb, isThenable } from "./synchronous";
import { OperationError } from "./errors";

const EPOCH_MAX_LENGTH = 128;

/** The controller's shared status wait pool, for project and test run waits. */
export interface ProjectWaitPool {
  /** Identifies the controller run; cursors issued under another epoch never match. */
  readonly epoch: string;
  /**
   * A wakeup source for one wait: `busy` at a shared limit, `closed` after
   * shutdown. Its first read resolves at once, later ones per sampling period.
   */
  openProject(projectId: string, sessionKey: string): AsyncIterableIterator<void> | "busy" | "closed";
}

const unavailable = () => new OperationError("unavailable", "wait_unavailable", { retry: "retry" });
const invalidSource = () => new OperationError("internal", "invalid_stream");
const finished = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
export const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("base64url");

/**
 * The caller's binding and the pool's session key: the verified coordination
 * session when the authority carries one, otherwise the durable principal.
 * Namespaced and of fixed length; a digest, so no session ID, account ID or
 * secret appears in it.
 */
export function callerBinding(authority: CurrentAuthority): string {
  const session = authority.coordinationSession;
  if (session !== null) return `project.wait:session:${digest(JSON.stringify(["session", session.id, session.generation]))}`;
  const principal = durablePrincipal(authority);
  return `project.wait:principal:${digest(JSON.stringify(["principal", principal.kind, principal.kind === "account" ? principal.accountId : null]))}`;
}

export function currentEpoch(pool: ProjectWaitPool): string {
  let epoch: unknown;
  try { epoch = pool.epoch; } catch { throw unavailable(); }
  if (typeof epoch !== "string" || epoch.length < 1 || epoch.length > EPOCH_MAX_LENGTH) throw new OperationError("internal", "invalid_wait_epoch");
  return epoch;
}

/**
 * Maps the pool's wakeups to ticks. A plain iterator, not an async generator:
 * `return()` reaches the pool at once, even while a read is pending, and that
 * read then settles `done`. A rejected read (the pool closed or the session
 * was cancelled) is `unavailable`/`wait_unavailable`, without its message.
 */
export function wakeups<T>(source: AsyncIterator<void>, tick: T): AsyncIterableIterator<T> {
  let ended = false;
  const iterator: AsyncIterableIterator<T> = {
    next() {
      if (ended) return Promise.resolve(finished());
      let read: unknown;
      try { read = source.next(); } catch { return Promise.reject(unavailable()); }
      return Promise.resolve(read).then((result: unknown): IteratorResult<T> => {
        if (ended) return finished();
        if (typeof result !== "object" || result === null) throw invalidSource();
        const done: unknown = (result as { done?: unknown }).done;
        if (done === true) return finished();
        if (done !== undefined && done !== false) throw invalidSource();
        return { done: false, value: tick };
      }, (): never => { throw unavailable(); }).then(undefined, (error: unknown) => {
        if (ended) return finished();
        throw error;
      });
    },
    return() {
      if (ended) return Promise.resolve(finished());
      ended = true;
      const close = source.return;
      if (typeof close !== "function") return Promise.resolve(finished());
      let closing: unknown;
      try { closing = Reflect.apply(close, source, []); } catch (error) { return Promise.reject(error); }
      return Promise.resolve(closing).then(finished);
    },
    [Symbol.asyncIterator]() { return this; },
  };
  return iterator;
}

/** Opens the pool's wakeup source for this caller; a refusal retains nothing. */
export function openSource(pool: ProjectWaitPool, projectId: string, binding: string): AsyncIterator<void> {
  let opened: unknown;
  try { opened = pool.openProject(projectId, binding); } catch { throw unavailable(); }
  if (opened === "busy") throw new OperationError("busy", "too_many_waiters", { retry: "retry" });
  if (opened === "closed") throw unavailable();
  if (isThenable(opened)) { absorb(opened); throw invalidSource(); }
  if (typeof opened !== "object" || opened === null || typeof (opened as AsyncIterator<void>).next !== "function") {
    const close: unknown = typeof opened === "object" && opened !== null ? (opened as AsyncIterator<void>).return : undefined;
    if (typeof close === "function") { try { absorb(Reflect.apply(close, opened, [])); } catch { /* nothing more to release */ } }
    throw invalidSource();
  }
  return opened as AsyncIterator<void>;
}

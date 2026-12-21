import { randomUUID } from "node:crypto";

/**
 * One controller-wide budget for status waits: the legacy run waits of
 * `StatusService` and the `project.wait` streams of the operations runner.
 * The pool holds no admission and no store: it counts slots, owns the one
 * shared sampling timer and wakes its waiters. Every data read, timeout read
 * and authorization happens in the caller's own admitted phases.
 *
 * Limits apply across both target kinds: 128 slots, 64 distinct targets and
 * four slots per session key. Diagnostics report counts only, never a
 * project ID, run ID or session key.
 */
const SAMPLE_MS = 1_000;
const MAX_WAITERS = 128;
const MAX_TARGETS = 64;
const MAX_SESSION_WAITERS = 4;

/** Message of the error a waiter receives when the pool closes. */
export const STATUS_WAIT_CLOSED = "STATUS_CLOSED";
/** Message of the error a waiter receives when its session is cancelled. */
export const STATUS_WAIT_CANCELLED = "STATUS_WAIT_CANCELLED";

type SlotKind = "legacy" | "project";

interface Slot {
  readonly kind: SlotKind;
  /** Internal key, namespaced by kind; never leaves the pool. */
  readonly target: string;
  readonly session: string;
  readonly sampler: Sampler | null;
  /** Called once, after the pool already freed the slot. Must not throw. */
  readonly revoke: (message: string) => void;
  released: boolean;
}

interface Sampler {
  readonly tick: () => void;
  slots: number;
}

/** A reserved legacy slot. `release` is idempotent. */
export interface StatusWaitSlot { release(): void }

/**
 * A grouped sampling pass registered by `StatusService`. The pool calls
 * `tick` once per sampling period, only while this sampler holds a slot.
 */
export interface StatusWaitSampler {
  /**
   * Reserves one slot. `revoke` runs synchronously, at most once, when
   * `close` or `cancelSession` frees the slot, with the fixed message.
   */
  reserve(targetKey: string, sessionKey: string, revoke: (message: string) => void): StatusWaitSlot | "busy" | "closed";
}

export interface StatusWaitPoolDiagnostics {
  waiters: number;
  legacyWaiters: number;
  projectWaiters: number;
  targets: number;
  samplerTimers: number;
}

export interface StatusWaitSessionDiagnostics {
  waiters: number;
  legacyWaiters: number;
  projectWaiters: number;
}

const done = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
const wakeup = (): IteratorYieldResult<void> => ({ done: false, value: undefined });

interface PoolPort {
  release(slot: Slot): boolean;
  waiting(wait: ProjectWait): void;
  settled(wait: ProjectWait): void;
}

/**
 * Wakeup source of one `project.wait`. The first `next()` resolves at once,
 * each later one at the next sampling tick. `return()` settles every pending
 * read with `done`, frees the slot once and stops the wakeups. After `close`
 * or `cancelSession` every read rejects with the fixed message until
 * `return()`.
 */
class ProjectWait implements AsyncIterableIterator<void> {
  slot: Slot | null = null;
  private started = false;
  private finished = false;
  private failure: string | null = null;
  private readonly pending: Array<{ resolve: (result: IteratorResult<void>) => void; reject: (error: Error) => void }> = [];

  constructor(private readonly pool: PoolPort) {}

  next(): Promise<IteratorResult<void>> {
    if (this.finished) return Promise.resolve(done());
    if (this.failure !== null) return Promise.reject(new Error(this.failure));
    if (!this.started) {
      this.started = true;
      return Promise.resolve(wakeup());
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.pool.waiting(this);
    });
  }

  return(): Promise<IteratorResult<void>> {
    if (!this.finished) {
      this.finished = true;
      if (this.slot) this.pool.release(this.slot);
      this.pool.settled(this);
      for (const read of this.pending.splice(0)) read.resolve(done());
    }
    return Promise.resolve(done());
  }

  [Symbol.asyncIterator](): this { return this; }

  /** Resolves the oldest pending read. Returns whether more reads remain. */
  wake(): boolean {
    this.pending.shift()?.resolve(wakeup());
    return this.pending.length > 0;
  }

  /** The pool already freed the slot. Rejects only reads the consumer awaits. */
  revoke(message: string): void {
    if (this.finished) return;
    this.failure = message;
    this.pool.settled(this);
    for (const read of this.pending.splice(0)) read.reject(new Error(message));
  }
}

export class StatusWaitPool {
  /** Identifies this controller run; cursors from another epoch never match. */
  readonly epoch: string = randomUUID();
  private readonly slots = new Set<Slot>();
  private readonly targetCounts = new Map<string, number>();
  private readonly sessionCounts = new Map<string, number>();
  private readonly samplers = new Set<Sampler>();
  /** Project waits with at least one pending read. */
  private readonly waking = new Set<ProjectWait>();
  private samplerSlots = 0;
  private timer: NodeJS.Timeout | null = null;
  private isClosed = false;
  private readonly port: PoolPort = {
    release: slot => this.release(slot),
    waiting: wait => { if (!this.waking.has(wait)) { this.waking.add(wait); this.refreshTimer(); } },
    settled: wait => { if (this.waking.delete(wait)) this.refreshTimer(); },
  };

  get closed(): boolean { return this.isClosed; }

  /**
   * Opens a wakeup source for one project wait, or answers `busy` when a
   * shared limit is reached and `closed` after shutdown. Nothing is retained
   * for a refusal.
   */
  openProject(projectId: string, sessionKey: string): AsyncIterableIterator<void> | "busy" | "closed" {
    if (typeof projectId !== "string" || typeof sessionKey !== "string") throw new TypeError("Invalid status wait key.");
    const wait = new ProjectWait(this.port);
    const slot = this.admit("project", projectId, sessionKey, null, message => wait.revoke(message));
    if (typeof slot === "string") return slot;
    wait.slot = slot;
    return wait;
  }

  /** Registers a grouped sampling pass (`StatusService`). */
  attachSampler(tick: () => void): StatusWaitSampler {
    const sampler: Sampler = { tick, slots: 0 };
    this.samplers.add(sampler);
    return {
      reserve: (targetKey, sessionKey, revoke) => {
        const slot = this.admit("legacy", targetKey, sessionKey, sampler, revoke);
        if (typeof slot === "string") return slot;
        return { release: () => { this.release(slot); } };
      },
    };
  }

  diagnostics(): StatusWaitPoolDiagnostics;
  diagnostics(sessionKey: string): StatusWaitSessionDiagnostics;
  diagnostics(sessionKey?: string): StatusWaitPoolDiagnostics | StatusWaitSessionDiagnostics {
    let legacyWaiters = 0;
    let projectWaiters = 0;
    for (const slot of this.slots) {
      if (sessionKey !== undefined && slot.session !== sessionKey) continue;
      if (slot.kind === "legacy") legacyWaiters += 1; else projectWaiters += 1;
    }
    const waiters = legacyWaiters + projectWaiters;
    if (sessionKey !== undefined) return { waiters, legacyWaiters, projectWaiters };
    return { waiters, legacyWaiters, projectWaiters, targets: this.targetCounts.size, samplerTimers: this.timer ? 1 : 0 };
  }

  /** Frees every slot synchronously; each waiter learns the source closed. */
  close(): void {
    this.isClosed = true;
    this.revokeWhere(() => true, STATUS_WAIT_CLOSED);
    this.refreshTimer();
  }

  /** Frees the session's slots synchronously; each waiter learns it was cancelled. */
  cancelSession(sessionKey: string): void {
    this.revokeWhere(slot => slot.session === sessionKey, STATUS_WAIT_CANCELLED);
  }

  private admit(kind: SlotKind, key: string, session: string, sampler: Sampler | null, revoke: (message: string) => void): Slot | "busy" | "closed" {
    if (this.isClosed) return "closed";
    const target = `${kind}\u0000${key}`;
    if (this.slots.size >= MAX_WAITERS) return "busy";
    if ((this.sessionCounts.get(session) ?? 0) >= MAX_SESSION_WAITERS) return "busy";
    if (!this.targetCounts.has(target) && this.targetCounts.size >= MAX_TARGETS) return "busy";
    const slot: Slot = { kind, target, session, sampler, revoke, released: false };
    this.slots.add(slot);
    this.targetCounts.set(target, (this.targetCounts.get(target) ?? 0) + 1);
    this.sessionCounts.set(session, (this.sessionCounts.get(session) ?? 0) + 1);
    if (sampler) { sampler.slots += 1; this.samplerSlots += 1; }
    this.refreshTimer();
    return slot;
  }

  /** Frees a slot once. Returns false when it was already free. */
  private release(slot: Slot): boolean {
    if (slot.released) return false;
    slot.released = true;
    this.slots.delete(slot);
    decrement(this.targetCounts, slot.target);
    decrement(this.sessionCounts, slot.session);
    if (slot.sampler) { slot.sampler.slots -= 1; this.samplerSlots -= 1; }
    this.refreshTimer();
    return true;
  }

  private revokeWhere(matches: (slot: Slot) => boolean, message: string): void {
    for (const slot of [...this.slots]) {
      if (!matches(slot) || !this.release(slot)) continue;
      try { slot.revoke(message); } catch { /* a waiter's cleanup cannot stop the others */ }
    }
  }

  /** The timer runs only while a legacy slot exists or a project read waits. */
  private refreshTimer(): void {
    const needed = !this.isClosed && (this.samplerSlots > 0 || this.waking.size > 0);
    if (needed && !this.timer) {
      this.timer = setInterval(() => this.tick(), SAMPLE_MS);
      this.timer.unref();
    } else if (!needed && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private tick(): void {
    // Wakeups only: no read, no admission. Each consumer reads in its own phase.
    for (const wait of [...this.waking]) if (!wait.wake()) this.waking.delete(wait);
    for (const sampler of [...this.samplers]) {
      if (sampler.slots === 0) continue;
      try { sampler.tick(); } catch { /* the sampler settles its own waiters */ }
    }
    this.refreshTimer();
  }
}

function decrement(counts: Map<string, number>, key: string): void {
  const count = (counts.get(key) ?? 1) - 1;
  if (count > 0) counts.set(key, count); else counts.delete(key);
}

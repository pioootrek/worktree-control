import { randomUUID } from "node:crypto";
import { EVENT_MAX_IDS, type EventKind } from "@/shared/contracts/event-operations";
import type { EventSource, EventSourceItem, StoredPrincipal } from "../modules/operations";

type Limits = { readonly [K in keyof typeof EVENT_HUB_LIMITS]: number };

export const EVENT_HUB_LIMITS = Object.freeze({
  /**
   * Open streams, in total and per principal; the installation is one principal. All accounts together leave a share
   * for the installation, whose dashboard reads nothing again without its stream.
   */
  streams: 32, streamsOfAccounts: 24, streamsPerAccount: 4, streamsPerInstallation: 16,
  /** Changes within one window reach a subscriber as one item. */
  windowMs: 250,
  heartbeatMs: 20_000,
  /** A stream then ends normally and the client reconnects. */
  lifetimeMs: 30 * 60_000,
});

/**
 * Something changed: the named registrations in the ways of `kinds`, the
 * named projects (a project itself, or a registration that was detached from
 * it and resolves no more; always `topology`), or, without any name, the
 * controller. An unnamed change reaches every subscriber, so a publisher names
 * what it knows.
 */
export interface EventChange {
  kinds: readonly EventKind[];
  registrationIds?: readonly string[];
  projectIds?: readonly string[];
}

/**
 * What a project or registration mutation changed for one affected parent. A
 * detached registration resolves no more and a moved one resolves only to its
 * new project, so the project is named too, for the readers who lose it.
 */
export function projectMutationChange(projectId: string | null, registrationId: string | null, operationId: string): EventChange {
  const detached = operationId === "registration.detach";
  const nameProject = registrationId === null || detached || operationId === "registration.move";
  const named = registrationId !== null && !detached;
  return {
    kinds: named ? ["topology", "metadata"] : ["topology"],
    registrationIds: named ? [registrationId] : [],
    projectIds: nameProject && projectId !== null ? [projectId] : [],
  };
}

/**
 * The source of `events.subscribe` (D3-8b). Publishing only marks bounded sets
 * and arms timers: it never waits, never uses or joins an admission, and works
 * the same inside and outside an admitted operation. Authorization happens
 * where an item is released, never here.
 */
export class EventHub implements EventSource {
  readonly #epoch = randomUUID();
  readonly #limits: Limits;
  readonly #subscriptions = new Set<Subscription>();
  readonly #principals = new Map<string, number>();
  #closed = false;

  constructor(limits: Partial<Limits> = {}) { this.#limits = { ...EVENT_HUB_LIMITS, ...limits }; }

  /** Streams open now. */
  get streams(): number { return this.#subscriptions.size; }

  subscribe(principal: StoredPrincipal): AsyncIterableIterator<EventSourceItem> | "busy" | "closed" {
    if (this.#closed) return "closed";
    const { streams, streamsOfAccounts, streamsPerAccount, streamsPerInstallation } = this.#limits;
    const account = principal.kind === "account";
    const key = account ? `account:${principal.accountId}` : principal.kind;
    const held = this.#principals.get(key) ?? 0;
    if (this.#subscriptions.size >= streams || held >= (account ? streamsPerAccount : streamsPerInstallation)) return "busy";
    if (account && this.#subscriptions.size - (this.#principals.get("installation") ?? 0) >= streamsOfAccounts) return "busy";
    this.#principals.set(key, held + 1);
    const subscription = new Subscription(this.#epoch, this.#limits, () => {
      this.#subscriptions.delete(subscription);
      const left = this.#principals.get(key)! - 1;
      if (left > 0) this.#principals.set(key, left); else this.#principals.delete(key);
    });
    this.#subscriptions.add(subscription);
    return subscription;
  }

  publish = (change: EventChange): void => { for (const subscription of this.#subscriptions) subscription.changed(change); };

  publishKnowledge = (projectId: string): void => { for (const subscription of this.#subscriptions) subscription.knowledgeChanged(projectId); };

  /** Ends every stream after a policy change or when maintenance starts; clients reconnect under the current policy. */
  disconnectAll(): void { for (const subscription of [...this.#subscriptions]) subscription.end(); }

  /** Shutdown: ends every stream and refuses new ones. */
  close(): void {
    this.#closed = true;
    this.disconnectAll();
  }
}

type Changes = Map<string, Set<EventKind>>;

/** One subscriber: its pending changes, timers and budget slot, all released by the first `end()`. */
class Subscription implements AsyncIterableIterator<EventSourceItem> {
  #registrations: Changes = new Map();
  #projects = new Set<string>();
  #kinds = new Set<EventKind>();
  #knowledge = new Set<string>();
  #ready = true;
  /** The window elapsed: what is pending may be taken. */
  #due = false;
  #heartbeat = false;
  #ended = false;
  #window: NodeJS.Timeout | null = null;
  /** On its own fixed schedule, whatever is published, so it says nothing about hidden changes. */
  readonly #beat: NodeJS.Timeout;
  readonly #lifetime: NodeJS.Timeout;
  #reader: ((result: IteratorResult<EventSourceItem>) => void) | null = null;

  constructor(private readonly epoch: string, private readonly limits: Limits, private readonly released: () => void) {
    this.#beat = setInterval(() => { this.#heartbeat = true; this.#wake(); }, limits.heartbeatMs);
    this.#beat.unref();
    this.#lifetime = setTimeout(() => { this.end(); }, limits.lifetimeMs);
    this.#lifetime.unref();
  }

  changed({ kinds, registrationIds = [], projectIds = [] }: EventChange): void {
    if (this.#ended) return;
    if (registrationIds.length === 0 && projectIds.length === 0) for (const kind of kinds) this.#kinds.add(kind);
    for (const id of projectIds) this.#projects.add(id);
    if (!registrationIds.every(id => mark(this.#registrations, id, kinds))) {
      // Too many names to keep: one change of everything, with every pending kind.
      for (const pending of this.#registrations.values()) for (const kind of pending) this.#kinds.add(kind);
      this.#registrations.clear();
      for (const kind of kinds) this.#kinds.add(kind);
    }
    if (this.#projects.size > EVENT_MAX_IDS) { this.#projects.clear(); this.#kinds.add("topology"); }
    this.#arm();
  }

  knowledgeChanged(projectId: string): void {
    if (this.#ended) return;
    // Knowledge has no `all`: the client reconnects and reads again instead of missing a project.
    if (this.#knowledge.size >= EVENT_MAX_IDS && !this.#knowledge.has(projectId)) { this.end(); return; }
    this.#knowledge.add(projectId);
    this.#arm();
  }

  /** One read at a time, as the runner reads. */
  next(): Promise<IteratorResult<EventSourceItem>> {
    const result = this.#take();
    return result ? Promise.resolve(result) : new Promise(resolve => { this.#reader = resolve; });
  }

  return(): Promise<IteratorResult<EventSourceItem>> {
    this.end();
    return Promise.resolve({ done: true, value: undefined });
  }

  [Symbol.asyncIterator]() { return this; }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    if (this.#window) clearTimeout(this.#window);
    clearInterval(this.#beat);
    clearTimeout(this.#lifetime);
    for (const pending of [this.#registrations, this.#projects, this.#kinds, this.#knowledge]) pending.clear();
    this.released();
    this.#wake();
  }

  #arm(): void {
    if (this.#window || this.#due) return;
    this.#window = setTimeout(() => { this.#window = null; this.#due = true; this.#wake(); }, this.limits.windowMs);
    this.#window.unref();
  }

  #wake(): void {
    const reader = this.#reader;
    const result = reader && this.#take();
    if (!reader || !result) return;
    this.#reader = null;
    reader(result);
  }

  /** The end, the next item, or `null` when there is nothing to tell yet. */
  #take(): IteratorResult<EventSourceItem> | null {
    if (this.#ended) return { done: true, value: undefined };
    const item = this.#item();
    return item && { done: false, value: item };
  }

  #item(): EventSourceItem | null {
    if (this.#ready) { this.#ready = false; return { type: "ready", epoch: this.epoch }; }
    if (this.#due) {
      const item = this.#pending();
      this.#due = this.#registrations.size > 0 || this.#projects.size > 0 || this.#kinds.size > 0 || this.#knowledge.size > 0;
      return item;
    }
    if (this.#heartbeat) { this.#heartbeat = false; return { type: "heartbeat" }; }
    return null;
  }

  /** One item of an elapsed window: named registrations, then what no registration names, then Knowledge. */
  #pending(): EventSourceItem {
    if (this.#registrations.size > 0) {
      const registrations = this.#registrations;
      this.#registrations = new Map();
      return { type: "registrations-changed", registrations };
    }
    if (this.#projects.size > 0 || this.#kinds.size > 0) {
      const item: EventSourceItem = { type: "changed", projects: this.#projects, kinds: this.#kinds };
      this.#projects = new Set(); this.#kinds = new Set();
      return item;
    }
    const projectIds = [...this.#knowledge];
    this.#knowledge.clear();
    return { type: "knowledge-changed", projectIds };
  }
}

/** Marks `id` as changed; `false` when the map is full. */
function mark(changes: Changes, id: string, kinds: readonly EventKind[]): boolean {
  let pending = changes.get(id);
  if (!pending) {
    if (changes.size >= EVENT_MAX_IDS) return false;
    changes.set(id, pending = new Set());
  }
  for (const kind of kinds) pending.add(kind);
  return true;
}

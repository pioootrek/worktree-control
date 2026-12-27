import type { KnowledgeCredential } from "./knowledge-client";

/**
 * Knowledge editor drafts of the installation dashboard (open and
 * installation access) are kept per dashboard session. Every view of that
 * dashboard reports the principal `installation`, so a principal-keyed draft
 * would outlive sign-out, a refused credential or a switch to open mode. The session is a random, opaque scope stored in this
 * tab's session storage: it contains no credential and nothing derived from
 * one, survives a reload of the same session, and ends only when the
 * dashboard calls `endInstallationDraftSession`. Account mode keeps its
 * drafts under the account principal and never creates installation storage.
 */

const SCOPE_KEY = "knowledge:installation-draft-scope:v1";
const ENTRY_PREFIX = "knowledge:installation-draft:v1:";
/**
 * Account drafts keyed by `knowledgeDraftIdentity`. The earlier account keys
 * (`knowledge:draft:` and `knowledge:memory-draft:v1:`) joined raw values with
 * `:`, so one key could belong to several editors: they are never read here
 * and never removed.
 */
const ACCOUNT_PREFIX = "knowledge:account-draft:v1:";
const SCOPE_PATTERN = /^[0-9a-f]{32}$/;

/** Ends with each session; a store opened before the end can no longer read, write or report success. */
let epoch = 0;

/**
 * A fresh marker for every value a store of this page stored under a key; no
 * draft text. A store remembers the marker current when it last read or wrote
 * the key, so an unchanged marker shows that no store wrote the key since
 * (`discardSaved`). Reads share the marker and never change it. A reload
 * starts empty, where no marker means no write of this page. A marker ends
 * with its key's removal, and installation markers also with their session;
 * every later write creates a new one.
 */
const lastWrite = new Map<string, object>();

/** Session storage of this tab, or null when the browser refuses it. */
function storage(): Storage | null {
  try { return globalThis.sessionStorage ?? null; } catch { return null; }
}

function readScope(store: Storage): string | null {
  try {
    const value = store.getItem(SCOPE_KEY);
    return value && SCOPE_PATTERN.test(value) ? value : null;
  } catch { return null; }
}

/** Removes every installation draft entry; nothing else under another prefix. */
function purgeEntries(store: Storage): void {
  try {
    const keys: string[] = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key?.startsWith(ENTRY_PREFIX)) keys.push(key);
    }
    for (const key of keys) {
      try { store.removeItem(key); } catch { /* The scope marker is already gone; the entry is unreachable. */ }
    }
  } catch { /* Storage refused the scan; entries of an ended scope stay unreachable. */ }
  for (const key of Array.from(lastWrite.keys())) if (key.startsWith(ENTRY_PREFIX)) lastWrite.delete(key);
}

function createScope(store: Storage): string | null {
  try {
    const scope = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, "0")).join("");
    // Entries left by an ended scope whose cleanup was refused are never adopted.
    purgeEntries(store);
    store.setItem(SCOPE_KEY, scope);
    return readScope(store) === scope ? scope : null;
  } catch { return null; }
}

/**
 * Ends the installation dashboard's draft session: drafts of the session are
 * discarded, editors opened during it can no longer write storage or deliver
 * late results, and the next editor starts a new scope. Call it on a refused
 * credential, on an explicit sign-in (including a sign-in link) and on sign-out.
 * Entries of any kind of credential under the session prefix are removed,
 * including ones no current kind writes.
 */
export function endInstallationDraftSession(): void {
  epoch += 1;
  const store = storage();
  if (!store) return;
  // Remove the marker first, so no reload can adopt the scope even if the entry cleanup fails.
  try { store.removeItem(SCOPE_KEY); } catch { /* The epoch still invalidates every open store. */ }
  purgeEntries(store);
}

/**
 * The editor a draft belongs to. A memory editor has no mode; a task, thread
 * or reply editor names its mode. `recordId` is absent when the editor creates
 * a record.
 */
export type KnowledgeDraftTarget = { principalId: string; projectId: string; recordId?: string }
  & ({ kind: "memory" } | { kind: "record"; mode: string });

/** A collision-free editor identity: built only by `knowledgeDraftIdentity`. */
export type KnowledgeDraftIdentity = string & { readonly __brand: "KnowledgeDraftIdentity" };

/**
 * The record segment. `encodeURIComponent` escapes `@`, so the two reserved
 * forms below never equal an encoded identifier. An absent record and a record
 * whose identifier is literally `new` both had the segment `new` in earlier
 * keys; each now has a reserved form of its own, so neither adopts a draft of
 * the other. Every other identifier keeps its earlier encoded segment.
 */
const ABSENT_RECORD = "@none";
const LITERAL_NEW_RECORD = "@new";
function recordSegment(recordId: string | undefined): string {
  if (recordId === undefined) return ABSENT_RECORD;
  return recordId === "new" ? LITERAL_NEW_RECORD : encodeURIComponent(recordId);
}

/**
 * The identity of one editor's draft: its editor key and, under a prefix
 * of the credential's kind, its storage key. Every value is percent-encoded and
 * the kind fixes the number of segments, so distinct targets never share an
 * identity, whatever `:` or `%` their values contain. Installation entries
 * whose earlier key named a record other than `new` keep that key.
 */
export function knowledgeDraftIdentity(target: KnowledgeDraftTarget): KnowledgeDraftIdentity {
  const fields = target.kind === "memory"
    ? ["memory", target.principalId, target.projectId]
    : ["record", target.principalId, target.projectId, target.mode];
  return [...fields.map(field => encodeURIComponent(field)), recordSegment(target.recordId)].join(":") as KnowledgeDraftIdentity;
}

/** One editor's draft slot. Every method fails safely when session storage is unavailable. */
export interface KnowledgeDraftStore {
  /** The stored draft, parsed but not validated, or null. */
  read(): unknown;
  write(value: unknown): void;
  /** Removes the stored draft; with `retryKey`, only while it still carries that idempotency key. */
  discard(retryKey?: string): void;
  /**
   * Removes the stored draft only while it is exactly `saved`, the value the
   * editor stored when it sent its save. A late answer of a closed editor
   * may arrive after the same editor was opened again and its draft changed
   * under the same retry key: that newer draft stays.
   *
   * When storage refused to store `saved` (a full quota), the entry still
   * holds the editor's earlier draft under the same retry key, which the
   * confirmed save supersedes. It is removed too, but only while `saved` is
   * exactly the value this store last failed to write, the entry is exactly
   * the value this store last read or stored, no store wrote the key since
   * that read or write, and both carry the same nonempty retry key. A store
   * opened again, or after a reload, therefore supersedes the draft it
   * restored. A draft that any other store wrote stays, even byte for byte
   * the same; another store's read changes nothing.
   */
  discardSaved(saved: unknown): void;
  /** False after the draft session ended: results of requests started before must not reach the dashboard. */
  live(): boolean;
}

function storedRetryKey(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const draft = value as { idempotencyKey?: unknown; key?: unknown };
  return draft.idempotencyKey ?? draft.key;
}

function slot(resolve: (create: boolean) => { store: Storage; key: string } | null, live: () => boolean): KnowledgeDraftStore {
  /** The serialized value storage last refused from this store; null after a stored write. */
  let refused: string | null = null;
  /** The entry this store last read or stored, with the write marker current then. */
  let observed: { key: string; text: string; mark: object | undefined } | null = null;
  const remove = (target: { store: Storage; key: string }) => {
    target.store.removeItem(target.key);
    lastWrite.delete(target.key);
    observed = null;
  };
  return {
    read() {
      const target = resolve(false);
      if (!target) return null;
      try {
        const text = target.store.getItem(target.key);
        const value = JSON.parse(text ?? "null") as unknown;
        observed = text === null ? null : { key: target.key, text, mark: lastWrite.get(target.key) };
        return value;
      } catch { return null; }
    },
    write(value) {
      let serialized: string | null = null;
      try { serialized = JSON.stringify(value); } catch { /* Never stored; nothing to supersede. */ }
      const target = resolve(true);
      if (!target || serialized === null) { refused = null; return; }
      try {
        target.store.setItem(target.key, serialized);
        const mark = {};
        lastWrite.set(target.key, mark);
        observed = { key: target.key, text: serialized, mark };
        refused = null;
      } catch {
        // The in-memory draft remains usable when storage is full; the entry keeps this store's earlier value.
        refused = serialized;
      }
    },
    discard(retryKey) {
      const target = resolve(false);
      if (!target) return;
      try {
        if (retryKey !== undefined) {
          let stored: unknown = null;
          try { stored = JSON.parse(target.store.getItem(target.key) ?? "null"); } catch { return; }
          if (storedRetryKey(stored) !== retryKey) return;
        }
        remove(target);
      } catch { /* The draft stays; its retry key makes a resubmission idempotent. */ }
    },
    discardSaved(saved) {
      const target = resolve(false);
      if (!target) return;
      try {
        const stored = target.store.getItem(target.key);
        if (stored === null) return;
        // `write` stores `JSON.stringify(value)`, so an unchanged draft is the same string.
        const serialized = JSON.stringify(saved);
        if (stored === serialized) { remove(target); return; }
        // Storage refused `saved` and still holds the draft this store last read or stored, untouched since.
        if (refused === null || refused !== serialized) return;
        if (observed === null || observed.key !== target.key || observed.text !== stored || lastWrite.get(target.key) !== observed.mark) return;
        const retryKey = storedRetryKey(saved);
        if (typeof retryKey !== "string" || retryKey === "" || storedRetryKey(JSON.parse(stored)) !== retryKey) return;
        remove(target);
      } catch { /* The draft stays; its retry key makes a resubmission idempotent. */ }
    },
    live,
  };
}

/**
 * The draft slot of one Knowledge editor, by its session's kind of credential.
 * An account session stores under the account prefix and `identity`. Every other
 * uses the current installation draft session, keyed by that kind and `identity`; the
 * session scope is created on the first write only, and a store never adopts a
 * scope other than the first one it used.
 */
export function openKnowledgeDraftStore(kind: KnowledgeCredential["kind"], identity: KnowledgeDraftIdentity): KnowledgeDraftStore {
  if (kind === "session") {
    return slot(() => {
      const store = storage();
      return store ? { store, key: `${ACCOUNT_PREFIX}${identity}` } : null;
    }, () => true);
  }
  const opened = epoch;
  let pinned: string | null = null;
  let ended = false;
  const live = () => !ended && opened === epoch;
  const suffix = `${encodeURIComponent(kind ?? "")}:${identity}`;
  return slot(create => {
    if (!live()) return null;
    const store = storage();
    if (!store) return null;
    const current = readScope(store);
    if (pinned) {
      if (current === pinned) return { store, key: `${ENTRY_PREFIX}${pinned}:${suffix}` };
      // The scope was removed or replaced outside this module: treat it as ended rather than adopt another.
      if (current !== null) ended = true;
      return null;
    }
    pinned = current ?? (create ? createScope(store) : null);
    return pinned ? { store, key: `${ENTRY_PREFIX}${pinned}:${suffix}` } : null;
  }, live);
}

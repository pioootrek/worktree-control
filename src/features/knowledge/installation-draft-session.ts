import type { KnowledgeAccess } from "./knowledge-client";

/**
 * Knowledge editor drafts of the installation dashboard (open and
 * installation access) are kept per dashboard session. Every view of that
 * dashboard reports the principal `installation`, so a principal-keyed draft
 * would outlive sign-out, a refused credential or a switch to open mode. The session is a random, opaque scope stored in this
 * tab's session storage: it contains no credential and nothing derived from
 * one, survives a reload of the same session, and ends only when the
 * dashboard calls `endInstallationDraftSession`. Account mode keeps its
 * account-principal keys and never creates installation storage.
 */

const SCOPE_KEY = "knowledge:installation-draft-scope:v1";
const ENTRY_PREFIX = "knowledge:installation-draft:v1:";
const SCOPE_PATTERN = /^[0-9a-f]{32}$/;

/** Ends with each session; a store opened before the end can no longer read, write or report success. */
let epoch = 0;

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
 * Entries of any access mode under the session prefix are removed, including
 * ones no current mode writes.
 */
export function endInstallationDraftSession(): void {
  epoch += 1;
  const store = storage();
  if (!store) return;
  // Remove the marker first, so no reload can adopt the scope even if the entry cleanup fails.
  try { store.removeItem(SCOPE_KEY); } catch { /* The epoch still invalidates every open store. */ }
  purgeEntries(store);
}

/** One editor's draft slot. Every method fails safely when session storage is unavailable. */
export interface KnowledgeDraftStore {
  /** The stored draft, parsed but not validated, or null. */
  read(): unknown;
  write(value: unknown): void;
  /** Removes the stored draft; with `retryKey`, only while it still carries that idempotency key. */
  discard(retryKey?: string): void;
  /** False after the draft session ended: results of requests started before must not reach the dashboard. */
  live(): boolean;
}

function storedRetryKey(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined;
  const draft = value as { idempotencyKey?: unknown; key?: unknown };
  return draft.idempotencyKey ?? draft.key;
}

function slot(resolve: (create: boolean) => { store: Storage; key: string } | null, live: () => boolean): KnowledgeDraftStore {
  return {
    read() {
      const target = resolve(false);
      if (!target) return null;
      try { return JSON.parse(target.store.getItem(target.key) ?? "null") as unknown; } catch { return null; }
    },
    write(value) {
      const target = resolve(true);
      if (!target) return;
      try { target.store.setItem(target.key, JSON.stringify(value)); } catch { /* The in-memory draft remains usable when storage is full. */ }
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
        target.store.removeItem(target.key);
      } catch { /* The draft stays; its retry key makes a resubmission idempotent. */ }
    },
    live,
  };
}

/**
 * The draft slot of one Knowledge editor. Account access uses `accountKey`
 * unchanged. Every other access uses the current installation draft session,
 * keyed by the access mode and `parts`; the session scope is created on the
 * first write only, and a store never adopts a scope other than the first one
 * it used.
 */
export function openKnowledgeDraftStore(access: KnowledgeAccess, accountKey: string, parts: readonly string[]): KnowledgeDraftStore {
  if (access === "account") {
    return slot(() => {
      const store = storage();
      return store ? { store, key: accountKey } : null;
    }, () => true);
  }
  const opened = epoch;
  let pinned: string | null = null;
  let ended = false;
  const live = () => !ended && opened === epoch;
  const suffix = [access, ...parts].map(part => encodeURIComponent(part)).join(":");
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

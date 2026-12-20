import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { endInstallationDraftSession, openKnowledgeDraftStore } from "./installation-draft-session";

const SCOPE_KEY = "knowledge:installation-draft-scope:v1";
const ENTRY_PREFIX = "knowledge:installation-draft:v1:";
const ACCOUNT_KEY = "knowledge:draft:account-1:p:task:new";
const LEGACY_INSTALLATION_KEY = "knowledge:draft:installation:p:task:new";
const parts = ["record", "installation", "p", "task", "new"] as const;

// Structural stand-in for the browser Storage, stubbed onto globalThis.
class MemoryStorage {
  readonly values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  getItem(key: string) { return this.values.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.values.keys())[index] ?? null; }
  removeItem(key: string) { this.values.delete(key); }
  setItem(key: string, value: string) { this.values.set(key, String(value)); }
}

/** A browser that refuses every storage call, as with disabled site data. */
class RefusingStorage extends MemoryStorage {
  override getItem(): string | null { throw new DOMException("denied", "SecurityError"); }
  override setItem(): void { throw new DOMException("denied", "SecurityError"); }
  override removeItem(): void { throw new DOMException("denied", "SecurityError"); }
  override key(): string | null { throw new DOMException("denied", "SecurityError"); }
}

let storage: MemoryStorage;
const entries = () => Array.from(storage.values.keys()).filter(key => key.startsWith(ENTRY_PREFIX));

beforeEach(() => {
  storage = new MemoryStorage();
  vi.stubGlobal("sessionStorage", storage);
});
afterEach(() => vi.unstubAllGlobals());

describe("installation draft session", () => {
  it("creates an opaque scope lazily, on the first write only", () => {
    const store = openKnowledgeDraftStore("installation", ACCOUNT_KEY, parts);
    expect(store.read()).toBeNull();
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    store.write({ body: "draft", idempotencyKey: "k1" });
    const scope = storage.getItem(SCOPE_KEY);
    expect(scope).toMatch(/^[0-9a-f]{32}$/);
    expect(entries()).toEqual([`${ENTRY_PREFIX}${scope}:installation:record:installation:p:task:new`]);
    expect(storage.getItem(ACCOUNT_KEY)).toBeNull();
  });

  it("separates access modes and never adopts an unscoped installation draft", () => {
    storage.setItem(LEGACY_INSTALLATION_KEY, JSON.stringify({ body: "before tracking", idempotencyKey: "old" }));
    const installation = openKnowledgeDraftStore("installation", LEGACY_INSTALLATION_KEY, parts);
    expect(installation.read()).toBeNull();
    installation.write({ body: "token draft", idempotencyKey: "k1" });
    expect(openKnowledgeDraftStore("open", LEGACY_INSTALLATION_KEY, parts).read()).toBeNull();
    expect(openKnowledgeDraftStore("installation", LEGACY_INSTALLATION_KEY, ["record", "installation", "p", "task", "other"]).read()).toBeNull();
    expect(openKnowledgeDraftStore("installation", LEGACY_INSTALLATION_KEY, parts).read()).toEqual({ body: "token draft", idempotencyKey: "k1" });
    expect(JSON.parse(storage.getItem(LEGACY_INSTALLATION_KEY)!)).toEqual({ body: "before tracking", idempotencyKey: "old" });
  });

  it("never reads a draft of the retired scoped access, even inside the current session", () => {
    const installation = openKnowledgeDraftStore("installation", "", parts);
    installation.write({ body: "token draft", idempotencyKey: "k1" });
    const scope = storage.getItem(SCOPE_KEY);
    // Negative control: the entry the removed separate Knowledge credential would have written in this scope.
    const scopedKey = `${ENTRY_PREFIX}${scope}:scoped:${parts.join(":")}`;
    storage.setItem(scopedKey, JSON.stringify({ body: "separate credential draft", idempotencyKey: "s1" }));
    expect(storage.getItem(scopedKey)).not.toBeNull();
    expect(openKnowledgeDraftStore("installation", "", parts).read()).toEqual({ body: "token draft", idempotencyKey: "k1" });
    expect(openKnowledgeDraftStore("open", "", parts).read()).toBeNull();
    expect(openKnowledgeDraftStore("account", "knowledge:draft:account-1:p:task:new", parts).read()).toBeNull();
    endInstallationDraftSession();
    expect(storage.getItem(scopedKey)).toBeNull();
    expect(entries()).toEqual([]);
  });

  it("keeps account drafts on their principal key and adds no installation storage", () => {
    const store = openKnowledgeDraftStore("account", ACCOUNT_KEY, parts);
    store.write({ body: "account draft", idempotencyKey: "a1" });
    expect(JSON.parse(storage.getItem(ACCOUNT_KEY)!)).toEqual({ body: "account draft", idempotencyKey: "a1" });
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    expect(entries()).toEqual([]);
    expect(openKnowledgeDraftStore("installation", ACCOUNT_KEY, parts).read()).toBeNull();
    endInstallationDraftSession();
    expect(store.live()).toBe(true);
    expect(openKnowledgeDraftStore("account", ACCOUNT_KEY, parts).read()).toEqual({ body: "account draft", idempotencyKey: "a1" });
  });

  it("recovers a draft after a reload of the same session, with its retry key", async () => {
    openKnowledgeDraftStore("open", "", parts).write({ body: "unsent", idempotencyKey: "retry-1", error: { code: "network_error" } });
    vi.resetModules();
    const reloaded = await import("./installation-draft-session");
    const store = reloaded.openKnowledgeDraftStore("open", "", parts);
    expect(store.live()).toBe(true);
    expect(store.read()).toEqual({ body: "unsent", idempotencyKey: "retry-1", error: { code: "network_error" } });
  });

  it("discards a saved draft only while it still carries the saved retry key", () => {
    const store = openKnowledgeDraftStore("installation", "", parts);
    store.write({ body: "newer", idempotencyKey: "k2" });
    store.discard("k1");
    expect(store.read()).toEqual({ body: "newer", idempotencyKey: "k2" });
    const memory = openKnowledgeDraftStore("installation", "", ["memory", "installation", "p", "new"]);
    memory.write({ body: "memory", key: "m1" });
    memory.discard("m1");
    expect(memory.read()).toBeNull();
    store.discard();
    expect(store.read()).toBeNull();
  });

  it("ends the session: removes its drafts, keeps unrelated ones and silences open stores", () => {
    storage.setItem(ACCOUNT_KEY, "{}");
    storage.setItem("unrelated", "kept");
    const before = openKnowledgeDraftStore("installation", "", parts);
    before.write({ body: "secret plan", idempotencyKey: "k1" });
    const oldScope = storage.getItem(SCOPE_KEY);

    endInstallationDraftSession();
    expect(before.live()).toBe(false);
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    expect(entries()).toEqual([]);
    expect(storage.getItem(ACCOUNT_KEY)).toBe("{}");
    expect(storage.getItem("unrelated")).toBe("kept");

    // A late write or discard of the old editor neither restores its draft nor starts a scope.
    before.write({ body: "late", idempotencyKey: "k1" });
    before.discard();
    expect(before.read()).toBeNull();
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    expect(entries()).toEqual([]);

    const after = openKnowledgeDraftStore("installation", "", parts);
    expect(after.live()).toBe(true);
    expect(after.read()).toBeNull();
    after.write({ body: "new session", idempotencyKey: "k2" });
    expect(storage.getItem(SCOPE_KEY)).not.toBe(oldScope);
    expect(before.read()).toBeNull();
  });

  it("does not adopt a scope that replaced the one a store already used", () => {
    const store = openKnowledgeDraftStore("installation", "", parts);
    store.write({ body: "first", idempotencyKey: "k1" });
    storage.setItem(SCOPE_KEY, "f".repeat(32));
    expect(store.read()).toBeNull();
    expect(store.live()).toBe(false);
  });

  it("discards entries of an ended scope whose cleanup was refused when a new scope starts", () => {
    storage.setItem(`${ENTRY_PREFIX}${"a".repeat(32)}:installation:record:installation:p:task:new`, "{\"body\":\"orphan\"}");
    storage.setItem("knowledge:draft:account-1:p:task:new", "{}");
    const store = openKnowledgeDraftStore("installation", "", parts);
    expect(store.read()).toBeNull();
    store.write({ body: "fresh", idempotencyKey: "k1" });
    expect(entries()).toHaveLength(1);
    expect(store.read()).toEqual({ body: "fresh", idempotencyKey: "k1" });
    expect(storage.getItem("knowledge:draft:account-1:p:task:new")).toBe("{}");
  });

  it("fails safely when the browser refuses session storage", () => {
    vi.stubGlobal("sessionStorage", new RefusingStorage());
    const store = openKnowledgeDraftStore("installation", "", parts);
    expect(() => store.write({ body: "in memory", idempotencyKey: "k1" })).not.toThrow();
    expect(store.read()).toBeNull();
    expect(() => store.discard()).not.toThrow();
    expect(store.live()).toBe(true);
    const account = openKnowledgeDraftStore("account", ACCOUNT_KEY, parts);
    expect(() => account.write({ body: "in memory" })).not.toThrow();
    expect(account.read()).toBeNull();
    expect(() => endInstallationDraftSession()).not.toThrow();
    expect(store.live()).toBe(false);
  });

  it("fails safely when reading session storage itself throws", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new DOMException("denied", "SecurityError"); } });
    try {
      const store = openKnowledgeDraftStore("open", "", parts);
      expect(() => store.write({ body: "in memory" })).not.toThrow();
      expect(store.read()).toBeNull();
      expect(() => endInstallationDraftSession()).not.toThrow();
      expect(store.live()).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
      else delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    }
  });
});

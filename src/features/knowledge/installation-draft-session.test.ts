import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { endInstallationDraftSession, knowledgeDraftIdentity, openKnowledgeDraftStore, type KnowledgeDraftTarget } from "./installation-draft-session";

const SCOPE_KEY = "knowledge:installation-draft-scope:v1";
const ENTRY_PREFIX = "knowledge:installation-draft:v1:";
const ACCOUNT_PREFIX = "knowledge:account-draft:v1:";
/** Keys the editors wrote before the identity builder: raw values joined with `:`. */
const LEGACY_ACCOUNT_TASK_KEY = "knowledge:draft:account-1:p:task:new";
const LEGACY_ACCOUNT_MEMORY_KEY = "knowledge:memory-draft:v1:account-1:p:new";
const LEGACY_INSTALLATION_KEY = "knowledge:draft:installation:p:task:new";
const taskDraft = knowledgeDraftIdentity({ kind: "record", principalId: "installation", projectId: "p", mode: "task" });
const accountTaskDraft = knowledgeDraftIdentity({ kind: "record", principalId: "account-1", projectId: "p", mode: "task" });
const ACCOUNT_KEY = `${ACCOUNT_PREFIX}${accountTaskDraft}`;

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

/** A browser whose session storage quota is exhausted while `full` is set. */
class QuotaStorage extends MemoryStorage {
  full = false;
  override setItem(key: string, value: string) {
    if (this.full) throw new DOMException("quota", "QuotaExceededError");
    super.setItem(key, value);
  }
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
    const store = openKnowledgeDraftStore("installation", taskDraft);
    expect(store.read()).toBeNull();
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    store.write({ body: "draft", idempotencyKey: "k1" });
    const scope = storage.getItem(SCOPE_KEY);
    expect(scope).toMatch(/^[0-9a-f]{32}$/);
    expect(entries()).toEqual([`${ENTRY_PREFIX}${scope}:installation:record:installation:p:task:@none`]);
    expect(storage.getItem(ACCOUNT_KEY)).toBeNull();
  });

  it("separates access modes and never adopts an unscoped installation draft", () => {
    storage.setItem(LEGACY_INSTALLATION_KEY, JSON.stringify({ body: "before tracking", idempotencyKey: "old" }));
    const installation = openKnowledgeDraftStore("installation", taskDraft);
    expect(installation.read()).toBeNull();
    installation.write({ body: "token draft", idempotencyKey: "k1" });
    expect(openKnowledgeDraftStore("open", taskDraft).read()).toBeNull();
    expect(openKnowledgeDraftStore("installation", knowledgeDraftIdentity({ kind: "record", principalId: "installation", projectId: "p", mode: "task", recordId: "other" })).read()).toBeNull();
    expect(openKnowledgeDraftStore("installation", taskDraft).read()).toEqual({ body: "token draft", idempotencyKey: "k1" });
    expect(JSON.parse(storage.getItem(LEGACY_INSTALLATION_KEY)!)).toEqual({ body: "before tracking", idempotencyKey: "old" });
  });

  it("never reads a draft of the retired scoped access, even inside the current session", () => {
    const installation = openKnowledgeDraftStore("installation", taskDraft);
    installation.write({ body: "token draft", idempotencyKey: "k1" });
    const scope = storage.getItem(SCOPE_KEY);
    // Negative control: the entry the removed separate Knowledge credential would have written in this scope.
    const scopedKey = `${ENTRY_PREFIX}${scope}:scoped:${taskDraft}`;
    storage.setItem(scopedKey, JSON.stringify({ body: "separate credential draft", idempotencyKey: "s1" }));
    expect(storage.getItem(scopedKey)).not.toBeNull();
    expect(openKnowledgeDraftStore("installation", taskDraft).read()).toEqual({ body: "token draft", idempotencyKey: "k1" });
    expect(openKnowledgeDraftStore("open", taskDraft).read()).toBeNull();
    expect(openKnowledgeDraftStore("account", taskDraft).read()).toBeNull();
    endInstallationDraftSession();
    expect(storage.getItem(scopedKey)).toBeNull();
    expect(entries()).toEqual([]);
  });

  it("keeps account drafts under the account principal and adds no installation storage", () => {
    const store = openKnowledgeDraftStore("account", accountTaskDraft);
    store.write({ body: "account draft", idempotencyKey: "a1" });
    expect(JSON.parse(storage.getItem(ACCOUNT_KEY)!)).toEqual({ body: "account draft", idempotencyKey: "a1" });
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    expect(entries()).toEqual([]);
    expect(openKnowledgeDraftStore("installation", accountTaskDraft).read()).toBeNull();
    endInstallationDraftSession();
    expect(store.live()).toBe(true);
    expect(openKnowledgeDraftStore("account", accountTaskDraft).read()).toEqual({ body: "account draft", idempotencyKey: "a1" });
  });

  it("recovers a draft after a reload of the same session, with its retry key", async () => {
    openKnowledgeDraftStore("open", taskDraft).write({ body: "unsent", idempotencyKey: "retry-1", error: { code: "network_error" } });
    vi.resetModules();
    const reloaded = await import("./installation-draft-session");
    const identity = reloaded.knowledgeDraftIdentity({ kind: "record", principalId: "installation", projectId: "p", mode: "task" });
    expect(identity).toBe(taskDraft);
    const store = reloaded.openKnowledgeDraftStore("open", identity);
    expect(store.live()).toBe(true);
    expect(store.read()).toEqual({ body: "unsent", idempotencyKey: "retry-1", error: { code: "network_error" } });
  });

  it("discards a saved draft only while it still carries the saved retry key", () => {
    const store = openKnowledgeDraftStore("installation", taskDraft);
    store.write({ body: "newer", idempotencyKey: "k2" });
    store.discard("k1");
    expect(store.read()).toEqual({ body: "newer", idempotencyKey: "k2" });
    const memory = openKnowledgeDraftStore("installation", knowledgeDraftIdentity({ kind: "memory", principalId: "installation", projectId: "p" }));
    memory.write({ body: "memory", key: "m1" });
    memory.discard("m1");
    expect(memory.read()).toBeNull();
    store.discard();
    expect(store.read()).toBeNull();
  });

  for (const access of ["installation", "open", "account"] as const) {
    it(`keeps a newer draft of a reopened editor when the closed editor's late save answers (${access})`, () => {
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const saved = { title: "Held", body: "held body", idempotencyKey: "k1", error: null };
      const newer = { ...saved, body: "newer body" };
      // The editor stores its draft and sends the save; the person closes it while the answer is held.
      const closed = openKnowledgeDraftStore(access, identity);
      closed.write(saved);
      // The same editor opens again, restores the draft and changes it under the same retry key.
      const reopened = openKnowledgeDraftStore(access, identity);
      expect(reopened.read()).toEqual(saved);
      reopened.write(newer);
      // The late answer may discard only the draft its save stored.
      closed.discardSaved(saved);
      expect(reopened.read()).toEqual(newer);
      expect(closed.read()).toEqual(newer);
      // The draft the current editor saved is removed on its own success.
      reopened.discardSaved(newer);
      expect(reopened.read()).toBeNull();
      // A reopened editor that changed nothing still loses the saved draft to the late answer.
      closed.write(saved);
      expect(reopened.read()).toEqual(saved);
      closed.discardSaved(saved);
      expect(reopened.read()).toBeNull();
      // A value storage cannot serialize never removes a draft.
      reopened.write(saved);
      expect(() => closed.discardSaved({ value: 1n })).not.toThrow();
      expect(reopened.read()).toEqual(saved);
    });
  }

  for (const access of ["installation", "open", "account"] as const) {
    it(`removes the superseded draft a full quota left behind once its save is confirmed (${access})`, () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
      const sent = { ...stale, body: "ab" };
      // The editor stores A; the quota then refuses AB, which the save sends under the same key.
      const editor = openKnowledgeDraftStore(access, identity);
      editor.write(stale);
      quota.full = true;
      editor.write(sent);
      // Failure or an unknown outcome: the entry keeps A with its key for recovery.
      expect(openKnowledgeDraftStore(access, identity).read()).toEqual(stale);
      // Another value than the one storage refused removes nothing.
      editor.discardSaved({ ...stale, body: "other" });
      expect(openKnowledgeDraftStore(access, identity).read()).toEqual(stale);
      // The confirmed AB supersedes A: reopening starts from the record, not from A under the used key.
      editor.discardSaved(sent);
      expect(openKnowledgeDraftStore(access, identity).read()).toBeNull();
    });

    it(`keeps a reopened editor's draft when a closed editor's save of a refused value answers late (${access})`, () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
      const sent = { ...stale, body: "ab" };
      const closed = openKnowledgeDraftStore(access, identity);
      closed.write(stale);
      quota.full = true;
      closed.write(sent);
      quota.full = false;
      // The same editor opens again and stores a draft under the same key, here byte for byte A.
      const reopened = openKnowledgeDraftStore(access, identity);
      expect(reopened.read()).toEqual(stale);
      reopened.write(stale);
      closed.discardSaved(sent);
      expect(reopened.read()).toEqual(stale);
      const newer = { ...stale, body: "newer" };
      reopened.write(newer);
      closed.discardSaved(sent);
      expect(reopened.read()).toEqual(newer);
    });

    it(`forgets a refused value once a later write is stored (${access})`, () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const editor = openKnowledgeDraftStore(access, identity);
      editor.write({ body: "a", idempotencyKey: "k1" });
      quota.full = true;
      editor.write({ body: "ab", idempotencyKey: "k1" });
      quota.full = false;
      editor.write({ body: "abc", idempotencyKey: "k1" });
      editor.discardSaved({ body: "ab", idempotencyKey: "k1" });
      expect(editor.read()).toEqual({ body: "abc", idempotencyKey: "k1" });
    });
  }

  it("never treats a draft restored after a reload as superseded by a value the earlier page could not store", async () => {
    const quota = new QuotaStorage();
    vi.stubGlobal("sessionStorage", quota);
    const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
    const sent = { ...stale, body: "ab" };
    const before = openKnowledgeDraftStore("installation", taskDraft);
    before.write(stale);
    quota.full = true;
    before.write(sent);
    // The reload drops the request in flight; the restored A keeps its key and is never guessed to be superseded.
    vi.resetModules();
    const reloaded = await import("./installation-draft-session");
    const store = reloaded.openKnowledgeDraftStore("installation", taskDraft);
    expect(store.read()).toEqual(stale);
    store.discardSaved(sent);
    expect(store.read()).toEqual(stale);
    store.discardSaved(stale);
    expect(store.read()).toBeNull();
  });

  for (const access of ["installation", "open", "account"] as const) {
    it(`removes the draft a reloaded editor restored once its save of a refused value is confirmed (${access})`, async () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
      const sent = { ...stale, body: "ab" };
      openKnowledgeDraftStore(access, identity).write(stale);
      quota.full = true;
      // The page reloads while the quota refuses every write: the new editor reads A but never stores it.
      vi.resetModules();
      const reloaded = await import("./installation-draft-session");
      const editor = reloaded.openKnowledgeDraftStore(access, identity);
      expect(editor.read()).toEqual(stale);
      editor.write(sent);
      // Failure or an unknown outcome keeps A; another store's read leaves the editor's right in place.
      expect(reloaded.openKnowledgeDraftStore(access, identity).read()).toEqual(stale);
      editor.discardSaved({ ...stale, body: "other" });
      expect(editor.read()).toEqual(stale);
      // The confirmed AB under the same key supersedes the restored A.
      editor.discardSaved(sent);
      expect(reloaded.openKnowledgeDraftStore(access, identity).read()).toBeNull();
    });

    it(`removes the draft a reopened editor restored once its save of a refused value is confirmed (${access})`, () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
      const sent = { ...stale, body: "ab" };
      const closed = openKnowledgeDraftStore(access, identity);
      closed.write(stale);
      quota.full = true;
      const reopened = openKnowledgeDraftStore(access, identity);
      expect(reopened.read()).toEqual(stale);
      reopened.write(sent);
      expect(closed.read()).toEqual(stale);
      reopened.discardSaved(sent);
      expect(closed.read()).toBeNull();
    });

    it(`keeps a restored draft that the refused value does not supersede (${access})`, async () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
      openKnowledgeDraftStore(access, identity).write(stale);
      quota.full = true;
      vi.resetModules();
      const reloaded = await import("./installation-draft-session");
      // An editor whose refused value carries another retry key saved another request.
      const k2 = reloaded.openKnowledgeDraftStore(access, identity);
      expect(k2.read()).toEqual(stale);
      const changedKey = { ...stale, body: "ab", idempotencyKey: "k2" };
      k2.write(changedKey);
      k2.discardSaved(changedKey);
      expect(k2.read()).toEqual(stale);
      // An editor that never read or stored the entry knows nothing of it.
      const blind = reloaded.openKnowledgeDraftStore(access, identity);
      const sent = { ...stale, body: "ab" };
      blind.write(sent);
      blind.discardSaved(sent);
      expect(blind.read()).toEqual(stale);
    });

    it(`keeps a restored draft when another store wrote the key after the read (${access})`, () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      const stale = { title: "A", body: "a", idempotencyKey: "k1", error: null };
      const sent = { ...stale, body: "ab" };
      openKnowledgeDraftStore(access, identity).write(stale);
      const editor = openKnowledgeDraftStore(access, identity);
      expect(editor.read()).toEqual(stale);
      // Another editor stores A again, byte for byte, under the same key.
      openKnowledgeDraftStore(access, identity).write(stale);
      quota.full = true;
      editor.write(sent);
      editor.discardSaved(sent);
      expect(editor.read()).toEqual(stale);
    });

    it(`keeps a superseded draft without a nonempty retry key (${access})`, () => {
      const quota = new QuotaStorage();
      vi.stubGlobal("sessionStorage", quota);
      const identity = access === "account" ? accountTaskDraft : taskDraft;
      for (const stale of [{ body: "a", idempotencyKey: "" }, { body: "a" }]) {
        quota.full = false;
        const editor = openKnowledgeDraftStore(access, identity);
        editor.write(stale);
        quota.full = true;
        const sent = { ...stale, body: "ab" };
        editor.write(sent);
        editor.discardSaved(sent);
        expect(editor.read()).toEqual(stale);
      }
    });
  }

  it("ignores a refused value of a store whose session ended", () => {
    const quota = new QuotaStorage();
    vi.stubGlobal("sessionStorage", quota);
    const sent = { body: "ab", idempotencyKey: "k1" };
    const before = openKnowledgeDraftStore("installation", taskDraft);
    before.write({ body: "a", idempotencyKey: "k1" });
    quota.full = true;
    before.write(sent);
    quota.full = false;
    endInstallationDraftSession();
    const after = openKnowledgeDraftStore("installation", taskDraft);
    after.write({ body: "a", idempotencyKey: "k1" });
    before.discardSaved(sent);
    expect(after.read()).toEqual({ body: "a", idempotencyKey: "k1" });
    expect(before.live()).toBe(false);
  });

  it("ends the session: removes its drafts, keeps unrelated ones and silences open stores", () => {
    storage.setItem(ACCOUNT_KEY, "{}");
    storage.setItem("unrelated", "kept");
    const before = openKnowledgeDraftStore("installation", taskDraft);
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
    before.discardSaved({ body: "late", idempotencyKey: "k1" });
    expect(before.read()).toBeNull();
    expect(storage.getItem(SCOPE_KEY)).toBeNull();
    expect(entries()).toEqual([]);

    const after = openKnowledgeDraftStore("installation", taskDraft);
    expect(after.live()).toBe(true);
    expect(after.read()).toBeNull();
    after.write({ body: "new session", idempotencyKey: "k2" });
    expect(storage.getItem(SCOPE_KEY)).not.toBe(oldScope);
    expect(before.read()).toBeNull();
  });

  it("does not adopt a scope that replaced the one a store already used", () => {
    const store = openKnowledgeDraftStore("installation", taskDraft);
    store.write({ body: "first", idempotencyKey: "k1" });
    storage.setItem(SCOPE_KEY, "f".repeat(32));
    expect(store.read()).toBeNull();
    expect(store.live()).toBe(false);
  });

  it("discards entries of an ended scope whose cleanup was refused when a new scope starts", () => {
    storage.setItem(`${ENTRY_PREFIX}${"a".repeat(32)}:installation:${taskDraft}`, "{\"body\":\"orphan\"}");
    storage.setItem(ACCOUNT_KEY, "{}");
    const store = openKnowledgeDraftStore("installation", taskDraft);
    expect(store.read()).toBeNull();
    store.write({ body: "fresh", idempotencyKey: "k1" });
    expect(entries()).toHaveLength(1);
    expect(store.read()).toEqual({ body: "fresh", idempotencyKey: "k1" });
    expect(storage.getItem(ACCOUNT_KEY)).toBe("{}");
  });

  it("fails safely when the browser refuses session storage", () => {
    vi.stubGlobal("sessionStorage", new RefusingStorage());
    const store = openKnowledgeDraftStore("installation", taskDraft);
    expect(() => store.write({ body: "in memory", idempotencyKey: "k1" })).not.toThrow();
    expect(store.read()).toBeNull();
    expect(() => store.discard()).not.toThrow();
    expect(() => store.discardSaved({ body: "in memory", idempotencyKey: "k1" })).not.toThrow();
    expect(store.live()).toBe(true);
    const account = openKnowledgeDraftStore("account", accountTaskDraft);
    expect(() => account.write({ body: "in memory" })).not.toThrow();
    expect(account.read()).toBeNull();
    expect(() => endInstallationDraftSession()).not.toThrow();
    expect(store.live()).toBe(false);
  });

  it("fails safely when reading session storage itself throws", () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new DOMException("denied", "SecurityError"); } });
    try {
      const store = openKnowledgeDraftStore("open", taskDraft);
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

describe("knowledge draft identity", () => {
  const memory = (principalId: string, projectId: string, recordId?: string): KnowledgeDraftTarget => ({ kind: "memory", principalId, projectId, ...(recordId === undefined ? {} : { recordId }) });
  const record = (principalId: string, projectId: string, mode: string, recordId?: string): KnowledgeDraftTarget => ({ kind: "record", principalId, projectId, mode, ...(recordId === undefined ? {} : { recordId }) });

  it("encodes every field and gives an absent record and a literal `new` reserved forms", () => {
    // Both of these were `knowledge:memory-draft:v1:ada:a:b:new` before.
    expect(knowledgeDraftIdentity(memory("ada", "a:b"))).toBe("memory:ada:a%3Ab:@none");
    expect(knowledgeDraftIdentity(memory("ada", "a", "b:new"))).toBe("memory:ada:a:b%3Anew");
    expect(knowledgeDraftIdentity(memory("ada", "a", "new"))).toBe("memory:ada:a:@new");
    expect(knowledgeDraftIdentity(memory("ada", "a", "@none"))).toBe("memory:ada:a:%40none");
    expect(knowledgeDraftIdentity(memory("ada", "a", "@new"))).toBe("memory:ada:a:%40new");
    expect(knowledgeDraftIdentity(memory("ada", "a", ":"))).toBe("memory:ada:a:%3A");
    expect(knowledgeDraftIdentity(memory("ada", "a", "%3A"))).toBe("memory:ada:a:%253A");
    // Both of these were `knowledge:draft:a:b:c:task:new` before.
    expect(knowledgeDraftIdentity(record("a:b", "c", "task"))).toBe("record:a%3Ab:c:task:@none");
    expect(knowledgeDraftIdentity(record("a", "b:c", "task"))).toBe("record:a:b%3Ac:task:@none");
    expect(knowledgeDraftIdentity(record("installation", "p", "edit", "new"))).toBe("record:installation:p:edit:@new");
    expect(knowledgeDraftIdentity(record("installation", "p", "edit"))).toBe("record:installation:p:edit:@none");
  });

  it("gives distinct targets distinct identities", () => {
    const targets = [
      memory("ada", "a:b"), memory("ada", "a", "b:new"), memory("ada", "a", "b"), memory("ada:a", "b"), memory("ada", "a", "new"), memory("ada", "a"),
      memory("ada", "a", "@none"), memory("ada", "a", "@new"), memory("ada", "a", ""), memory("ada", "a", ":"), memory("ada", "a", "%3A"), memory("ada", "a", "%253A"),
      memory("ada", "a", "new:x"), memory("bob", "a"), record("ada", "a", "task"), record("ada", "a", "task", "new"), record("ada", "a", "thread"),
      record("ada:a", "task", "new"), record("ada", "a:task", "new"), record("ada", "a", "task:new"), record("a:b", "c", "task"), record("a", "b:c", "task"),
      record("ada", "a", "edit", "x"), record("ada", "a", "reply", "x"), record("memory", "ada", "a"),
    ];
    const identities = targets.map(knowledgeDraftIdentity);
    expect(new Set(identities).size).toBe(targets.length);
  });

  it("separates creation from a record named `new`, and accounts and tuples, on the account path", () => {
    const create = openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("ada", "a:b")));
    create.write({ body: "new memory", key: "m1" });
    expect(openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("ada", "a", "b:new"))).read()).toBeNull();
    expect(openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("ada", "a:b", "new"))).read()).toBeNull();
    expect(openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("bob", "a:b"))).read()).toBeNull();
    openKnowledgeDraftStore("account", knowledgeDraftIdentity(record("a:b", "c", "task"))).write({ body: "task", idempotencyKey: "t1" });
    expect(openKnowledgeDraftStore("account", knowledgeDraftIdentity(record("a", "b:c", "task"))).read()).toBeNull();
    expect(openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("ada", "a:b"))).read()).toEqual({ body: "new memory", key: "m1" });
    expect(Array.from(storage.values.keys()).sort()).toEqual([`${ACCOUNT_PREFIX}memory:ada:a%3Ab:@none`, `${ACCOUNT_PREFIX}record:a%3Ab:c:task:@none`]);
  });

  it("never reads the earlier account keys and leaves them in place", () => {
    storage.setItem(LEGACY_ACCOUNT_TASK_KEY, JSON.stringify({ body: "old task", idempotencyKey: "old" }));
    storage.setItem(LEGACY_ACCOUNT_MEMORY_KEY, JSON.stringify({ body: "old memory", key: "old" }));
    const task = openKnowledgeDraftStore("account", accountTaskDraft);
    const created = openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("account-1", "p")));
    const literal = openKnowledgeDraftStore("account", knowledgeDraftIdentity(memory("account-1", "p", "new")));
    expect([task.read(), created.read(), literal.read()]).toEqual([null, null, null]);
    task.write({ body: "task", idempotencyKey: "t1" });
    created.write({ body: "created", key: "m1" });
    literal.discard();
    endInstallationDraftSession();
    expect(JSON.parse(storage.getItem(LEGACY_ACCOUNT_TASK_KEY)!)).toEqual({ body: "old task", idempotencyKey: "old" });
    expect(JSON.parse(storage.getItem(LEGACY_ACCOUNT_MEMORY_KEY)!)).toEqual({ body: "old memory", key: "old" });
    expect(task.read()).toEqual({ body: "task", idempotencyKey: "t1" });
    expect(literal.read()).toBeNull();
  });

  it("separates creation from a record named `new` in the installation session and keeps unambiguous earlier entries", () => {
    const create = openKnowledgeDraftStore("installation", knowledgeDraftIdentity(memory("installation", "p")));
    create.write({ body: "created", key: "m1" });
    const scope = storage.getItem(SCOPE_KEY)!;
    // Entries an earlier build wrote in this scope: `new` named either the creation or the record `new`; `t%3A1` named only record `t:1`.
    const ambiguous = `${ENTRY_PREFIX}${scope}:installation:memory:installation:p:new`;
    const unambiguous = `${ENTRY_PREFIX}${scope}:installation:record:installation:p:edit:t%3A1`;
    storage.setItem(ambiguous, JSON.stringify({ body: "either", key: "old" }));
    storage.setItem(unambiguous, JSON.stringify({ body: "edit before upgrade", idempotencyKey: "e1" }));

    const literal = openKnowledgeDraftStore("installation", knowledgeDraftIdentity(memory("installation", "p", "new")));
    expect(literal.read()).toBeNull();
    literal.write({ body: "record new", key: "m2" });
    expect(openKnowledgeDraftStore("installation", knowledgeDraftIdentity(memory("installation", "p"))).read()).toEqual({ body: "created", key: "m1" });
    expect(openKnowledgeDraftStore("installation", knowledgeDraftIdentity(memory("installation", "p", "new"))).read()).toEqual({ body: "record new", key: "m2" });
    expect(openKnowledgeDraftStore("installation", knowledgeDraftIdentity(record("installation", "p", "edit", "t:1"))).read()).toEqual({ body: "edit before upgrade", idempotencyKey: "e1" });
    expect(JSON.parse(storage.getItem(ambiguous)!)).toEqual({ body: "either", key: "old" });

    create.discard("m1");
    expect(literal.read()).toEqual({ body: "record new", key: "m2" });
    endInstallationDraftSession();
    expect(entries()).toEqual([]);
  });

  it("separates percent and colon record identifiers in the installation session", () => {
    openKnowledgeDraftStore("open", knowledgeDraftIdentity(record("installation", "p", "edit", ":"))).write({ body: "colon", idempotencyKey: "c" });
    expect(openKnowledgeDraftStore("open", knowledgeDraftIdentity(record("installation", "p", "edit", "%3A"))).read()).toBeNull();
    expect(openKnowledgeDraftStore("open", knowledgeDraftIdentity(record("installation", "p", "edit", ":"))).read()).toEqual({ body: "colon", idempotencyKey: "c" });
    expect(entries()).toEqual([`${ENTRY_PREFIX}${storage.getItem(SCOPE_KEY)}:open:record:installation:p:edit:%3A`]);
  });
});

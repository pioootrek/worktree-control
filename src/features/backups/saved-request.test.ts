import { describe, expect, it } from "vitest";

import { forgetRequest, maybeUnderWay, newRequest, readRequest, requestKey, saveRequest } from "./saved-request";

function memory(entries: Record<string, string> = {}) {
  const values = new Map(Object.entries(entries));
  return {
    values, getItem: (name: string) => values.get(name) ?? null, setItem: (name: string, value: string) => { values.set(name, value); }, removeItem: (name: string) => { values.delete(name); },
  };
}
const copy = { id: "backup-00000000-0000-4000-8000-000000000001", createdAt: "2026-12-24T09:00:00.000Z" };

describe("the request kept in the tab", () => {
  it("comes back for the same owner only, each kind on its own", () => {
    const storage = memory();
    const create = newRequest(null);
    const restore = { ...newRequest(copy, 300), openedAt: Date.now() + 5 };
    saveRequest(storage, "create", "installation", create);
    saveRequest(storage, "restore", "installation", restore);
    expect(readRequest(storage, "create", "installation")).toEqual(create);
    expect(readRequest(storage, "restore", "installation")).toEqual(restore);
    expect(readRequest(storage, "restore", "account:a")).toBeNull();
    forgetRequest(storage, "create");
    expect(readRequest(storage, "create", "installation")).toBeNull();
    expect(readRequest(storage, "restore", "installation")).toEqual(restore);
  });

  it("ignores what it did not write, and removes the entry of released versions, which held the start of a token", () => {
    const storage = memory({ "worktree-control-backup-operation": "{\"credential\":\"x\"}", "worktree-control-backup-restore": "{" });
    expect(readRequest(storage, "restore", "installation")).toBeNull();
    expect(storage.values.has("worktree-control-backup-operation")).toBe(false);
    for (const change of [{ key: "short" }, { sentAt: "1" }, { copyId: "/etc" }]) {
      storage.setItem("worktree-control-backup-restore", JSON.stringify({ owner: "installation", key: requestKey(), sentAt: 1, copyId: copy.id, ...change }));
      expect(readRequest(storage, "restore", "installation")).toBeNull();
    }
  });

  it("grants a restore the time to check its copy before a missing record means anything", () => {
    const openedAt = Date.now() + 600_000;
    const restore = { ...newRequest(copy, 300), openedAt }, create = { ...newRequest(null), openedAt };
    expect([0, 300_000, 419_000, 421_000].map(ms => maybeUnderWay(restore, openedAt + ms))).toEqual([true, true, true, false]);
    expect([10_000, 31_000].map(ms => maybeUnderWay(create, openedAt + ms))).toEqual([true, false]);
    // On its way it takes the time it takes.
    expect(maybeUnderWay(newRequest(copy, 300), openedAt * 2)).toBe(true);
    // A request saved without its times gets the longest check an operator can allow.
    const storage = memory();
    storage.setItem("worktree-control-backup-restore", JSON.stringify({ owner: "installation", key: requestKey(), sentAt: 7, copyId: copy.id }));
    expect(readRequest(storage, "restore", "installation")).toMatchObject({ sentAt: 7, openedAt: null, patience: 3_720_000 });
  });

  it("does without a storage that is blocked", () => {
    const refuse = () => { throw new Error("blocked"); };
    const storage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    expect(readRequest(storage, "create", "installation")).toBeNull();
    expect(() => { saveRequest(storage, "create", "installation", newRequest(null)); forgetRequest(storage, "create"); }).not.toThrow();
  });
});

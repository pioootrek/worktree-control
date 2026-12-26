import { describe, expect, it } from "vitest";

import { forgetRequest, readRequest, requestKey, saveRequest } from "./saved-request";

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
    const create = { key: requestKey(), sentAt: 1, copy: null };
    const restore = { key: requestKey(), sentAt: 2, copy };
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

  it("does without a storage that is blocked", () => {
    const refuse = () => { throw new Error("blocked"); };
    const storage = { getItem: refuse, setItem: refuse, removeItem: refuse };
    expect(readRequest(storage, "create", "installation")).toBeNull();
    expect(() => { saveRequest(storage, "create", "installation", { key: requestKey(), sentAt: 1, copy: null }); forgetRequest(storage, "create"); }).not.toThrow();
  });
});

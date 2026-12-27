import { describe, expect, it } from "vitest";

import { readStep, saveStep, type Step, type TabStorage } from "./saved-steps";

function memory(): (() => TabStorage) & { all: Map<string, string> } {
  const all = new Map<string, string>();
  const storage: TabStorage = { getItem: key => all.get(key) ?? null, setItem: (key, value) => { all.set(key, value); }, removeItem: key => { all.delete(key); } };
  return Object.assign(() => storage, { all });
}
const OWNER = "account:acct-1", PROJECT = "p-web";
const draft = { name: "Office", workerId: "office", ownId: false, suffix: "k7x2", presetIds: ["node:test"], accountId: "agent-ci" };
const form: Step = { kind: "form", editing: null, draft, sent: null, refusal: null };
const sent: Step = { ...form, sent: { key: "a".repeat(48), input: { projectId: PROJECT, workerId: "office", name: "Office", presetIds: ["node:test"], accountId: "agent-ci" }, reason: "new" } };
const refused: Step = { ...form, refusal: { kind: "conflict", reason: "installation_worker_limit" } };
const setup: Step = { kind: "setup", workerId: "office", reason: "first" };

describe("the kept step of a worker", () => {
  it("comes back to the same owner and project, and to nobody else", () => {
    const storage = memory();
    for (const step of [form, sent, refused, setup]) {
      saveStep(storage, OWNER, PROJECT, step);
      expect(readStep(storage, OWNER, PROJECT)).toEqual(step);
    }
    expect(readStep(storage, OWNER, "p-api")).toBeNull();
    expect(readStep(storage, "account:acct-2", PROJECT)).toBeNull();
    // Another owner of the tab takes the place of the first one's drafts.
    saveStep(storage, "account:acct-2", "p-api", form);
    expect(readStep(storage, OWNER, PROJECT)).toBeNull();
  });

  it("is kept for several projects at once, the oldest giving way", () => {
    const storage = memory();
    for (let index = 0; index < 9; index++) saveStep(storage, OWNER, `p-${index}`, form);
    expect([readStep(storage, OWNER, "p-0"), readStep(storage, OWNER, "p-1"), readStep(storage, OWNER, "p-8")]).toEqual([null, form, form]);
    saveStep(storage, OWNER, "p-1", null);
    expect([readStep(storage, OWNER, "p-1"), readStep(storage, OWNER, "p-8")]).toEqual([null, form]);
  });

  it("ignores what it did not write", () => {
    const storage = memory();
    saveStep(storage, OWNER, PROJECT, form);
    const [name] = [...storage.all.keys()];
    const read = (step: unknown) => { storage.all.set(name!, JSON.stringify({ owner: OWNER, steps: { [PROJECT]: step } })); return readStep(storage, OWNER, PROJECT); };
    for (const wrong of [null, 7, [], {}, { kind: "list" }, { kind: "setup" }, { kind: "form" }, { ...form, draft: { ...draft, presetIds: [1] } }, { ...form, draft: { ...draft, name: null } }, { ...form, draft: { ...draft, suffix: "<b>" } },
      { ...sent, sent: { key: "a".repeat(48), input: { workerId: "office" }, reason: "new" } }]) expect(read(wrong), JSON.stringify(wrong)).toBeNull();
    expect(read({ ...setup, reason: "toString" })).toEqual({ ...setup, reason: null });
    for (const refusal of [undefined, "conflict", { kind: "session", reason: null }, { kind: "toString" }]) expect(read({ ...form, refusal })).toEqual(form);
    expect(read({ ...form, refusal: { kind: "access", reason: 7 } })).toEqual({ ...form, refusal: { kind: "access", reason: null } });
    storage.all.set(name!, "{");
    expect(readStep(storage, OWNER, PROJECT)).toBeNull();
    expect(readStep(storage, OWNER, "__proto__")).toBeNull();
  });

  it("only loses the step where the browser keeps nothing", () => {
    const full = () => ({ getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); }, removeItem: () => {} });
    // With its site data blocked, a browser refuses the storage itself.
    const blocked = () => { throw new Error("blocked"); };
    for (const storage of [full, blocked]) {
      expect(() => saveStep(storage, OWNER, PROJECT, form)).not.toThrow();
      expect(readStep(storage, OWNER, PROJECT)).toBeNull();
    }
  });
});

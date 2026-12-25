import { describe, expect, it } from "vitest";

import { name as entryNameField } from "@/shared/contracts/configuration-fields";
import type { VaultEntryDto } from "@/shared/contracts/vault-results";
import {
  addRow, changeRow, compareValues, differing, draftProblems, draftValues, ENTRY_NAME_LENGTH, maySave, mergeValues, overlaps, patchOf, rebaseDraft, removeRow, renamed,
  restoreRow, searchEntries, startDraft, suggestedName, vaultReadFailureText, vaultWriteFailureText, type VaultBase, type VaultDraft,
} from "./vault-model";

const base: VaultBase = { name: "local", values: { API_KEY: "FAKE_KEY", API_URL: "http://localhost:4000", DEBUG: "1" } };
const keyOf = (draft: VaultDraft, name: string) => draft.rows.find(row => row.name === name)!.key;
const edit = (draft: VaultDraft, name: string, value: string) => changeRow(draft, keyOf(draft, name), { value });

describe("a draft of an entry", () => {
  it("sends nothing while nothing changed, and only what changed after that", () => {
    const draft = startDraft(base);
    expect(patchOf(draft, base)).toBeNull();
    expect(patchOf(edit(draft, "DEBUG", "1"), base)).toBeNull();
    expect(patchOf(addRow(draft), base)).toBeNull();
    const changed = removeRow(edit(addRow({ ...draft, name: " dev " }, "NEW", ""), "DEBUG", "0"), keyOf(draft, "API_URL"));
    expect(patchOf(changed, base)).toEqual({ name: "dev", values: { API_URL: null, DEBUG: "0", NEW: "" } });
  });

  it("renames a variable with its stored value, also when two swap their names", () => {
    const draft = startDraft(base);
    const one = changeRow(draft, keyOf(draft, "API_KEY"), { name: "TOKEN" });
    expect(patchOf(one, base)).toEqual({ values: { API_KEY: null, TOKEN: "FAKE_KEY" } });
    expect(renamed(one)).toEqual([{ from: "API_KEY", to: "TOKEN" }]);
    const swapped = changeRow(changeRow(draft, keyOf(draft, "API_KEY"), { name: "DEBUG" }), keyOf(draft, "DEBUG"), { name: "API_KEY" });
    expect(patchOf(swapped, base)).toEqual({ values: { API_KEY: "1", DEBUG: "FAKE_KEY" } });
    expect(maySave(draftProblems(swapped, base, [], false))).toBe(true);
  });

  it("drops an added row at once and keeps a stored one restorable", () => {
    const draft = addRow(startDraft(base), "NEW", "x");
    expect(removeRow(draft, keyOf(draft, "NEW")).rows).toHaveLength(3);
    const key = keyOf(draft, "DEBUG");
    const removed = removeRow(edit(draft, "DEBUG", "0"), key);
    expect(draftValues(removed, base)).not.toHaveProperty("DEBUG");
    expect(draftValues(restoreRow(removed, key), base)).toMatchObject({ DEBUG: "1" });
  });

  it("finds a problem beside its own row, and leaves a stored variable alone", () => {
    const older: VaultBase = { name: "old", values: { NODE_ENV: "test", APP: "1" } };
    let draft = startDraft(older);
    expect(maySave(draftProblems(draft, older, [], false))).toBe(true);
    draft = addRow(addRow(addRow(draft, "APP", "2"), "PATH", "/bin"), "", "value");
    expect([...draftProblems(draft, older, [], false).rows.values()]).toEqual(["duplicate_name", "reserved_name", "invalid_name"]);
    expect([...draftProblems(edit(startDraft(older), "APP", "a\nb"), older, [], false).rows.values()]).toEqual(["invalid_value"]);
    expect([...draftProblems(addRow(startDraft(older), "STAGE", "production"), older, [], false).rows.values()]).toEqual(["shared_environment"]);
  });

  it("checks the entry's name and its size", () => {
    const draft = startDraft(base);
    const nameOf = (name: string) => draftProblems({ ...draft, name }, base, ["local", "ci"], false).name;
    expect([nameOf("local"), nameOf(""), nameOf("a b"), nameOf("ci"), nameOf("other")]).toEqual([null, "missing", "invalid", "taken", null]);
    const empty: VaultBase = { name: "", values: {} };
    expect(draftProblems({ ...startDraft(empty), name: "new" }, empty, [], true).whole).toBe("no_variables");
    const fill = (count: number, prefix: string, value: string, start: VaultDraft) => Array.from({ length: count }).reduce<VaultDraft>((now, _, index) => addRow(now, `${prefix}${index}`, value), start);
    expect(draftProblems(fill(101, "V", "", startDraft(empty)), empty, [], true).whole).toBe("too_many_variables");
    expect(draftProblems(fill(7, "V", "x".repeat(8_000), startDraft(empty)), empty, [], true).whole).toBe("environment_too_large");
    const full: VaultBase = { name: "full", values: draftValues(fill(60, "OLD", "", startDraft(empty)), empty) };
    const cleared = { ...startDraft(full), rows: startDraft(full).rows.map(row => ({ ...row, removed: true })) };
    expect(draftProblems(fill(60, "NEW", "", cleared), full, [], false).whole).toBe("too_many_changes");
  });
});

describe("a .env in a draft", () => {
  it("changes, adds and brings back, keeps what the text leaves out and names it", () => {
    const draft = removeRow(addRow(startDraft(base)), 2);
    const merged = mergeValues(draft, base, { API_KEY: "FAKE_KEY", DEBUG: "2", EXTRA: "e" });
    expect(patchOf(merged.draft, base)).toEqual({ values: { DEBUG: "2", EXTRA: "e" } });
    expect(merged.missing).toEqual(["API_URL"]);
    expect(merged.draft.rows.every(row => row.name !== "")).toBe(true);
  });
});

describe("a draft after another person's save", () => {
  const theirs: VaultBase = { name: "shared", values: { API_KEY: "FAKE_OTHER", API_URL: "http://localhost:4000", THEIRS: "t" } };

  it("keeps their changes and puts the draft's on top", () => {
    let draft = edit(startDraft(base), "API_KEY", "FAKE_MINE");
    draft = addRow(removeRow(draft, keyOf(draft, "API_URL")), "MINE", "m");
    expect(overlaps(draft, base, theirs)).toEqual(["API_KEY"]);
    const rebased = rebaseDraft(draft, base, theirs);
    expect(draftValues(rebased, theirs)).toEqual({ API_KEY: "FAKE_MINE", MINE: "m", THEIRS: "t" });
    expect(rebased.name).toBe("shared");
    expect(patchOf(rebased, theirs)).toEqual({ values: { API_KEY: "FAKE_MINE", API_URL: null, MINE: "m" } });
  });

  it("has nothing left to send when both made the same change", () => {
    const draft = removeRow(edit(startDraft(base), "API_KEY", "FAKE_OTHER"), 2);
    expect(overlaps(draft, base, theirs)).toEqual([]);
    expect(patchOf(rebaseDraft(draft, base, theirs), theirs)).toBeNull();
  });
});

describe("a rename after another person's save", () => {
  const rename = (from: string, to: string, draft = startDraft(base)) => changeRow(draft, draft.rows.find(row => row.origin === from)!.key, { name: to });
  const theirs: VaultBase = { name: "local", values: { ...base.values, API_KEY: "FAKE_NEWER" } };

  it("takes their new value along, and overrides nothing", () => {
    const draft = rename("API_KEY", "TOKEN");
    expect(overlaps(draft, base, theirs)).toEqual([]);
    expect(patchOf(rebaseDraft(draft, base, theirs), theirs)).toEqual({ values: { API_KEY: null, TOKEN: "FAKE_NEWER" } });
    const swapped = rename("API_KEY", "DEBUG", rename("DEBUG", "API_KEY"));
    expect(overlaps(swapped, base, theirs)).toEqual([]);
    expect(draftValues(rebaseDraft(swapped, base, theirs), theirs)).toMatchObject({ API_KEY: "1", DEBUG: "FAKE_NEWER" });
  });

  it("keeps the draft's value where the draft gave one too", () => {
    const draft = rename("API_KEY", "TOKEN", edit(startDraft(base), "API_KEY", "FAKE_MINE"));
    expect(overlaps(draft, base, theirs)).toEqual(["API_KEY"]);
    expect(patchOf(rebaseDraft(draft, base, theirs), theirs)).toEqual({ values: { API_KEY: null, TOKEN: "FAKE_MINE" } });
  });

  it("replaces a variable they added under the same name", () => {
    const added: VaultBase = { name: "local", values: { ...base.values, TOKEN: "FAKE_THEIRS" } };
    const renamedToo = rename("API_KEY", "TOKEN");
    expect(overlaps(renamedToo, base, added)).toEqual(["TOKEN"]);
    const next = rebaseDraft(renamedToo, base, added);
    expect(patchOf(next, added)).toEqual({ values: { API_KEY: null, TOKEN: "FAKE_KEY" } });
    expect(maySave(draftProblems(next, added, [], false))).toBe(true);
    expect(patchOf(rebaseDraft(addRow(startDraft(base), "TOKEN", "FAKE_MINE"), base, added), added)).toEqual({ values: { TOKEN: "FAKE_MINE" } });
  });

  it("names a variable they took out, which the new name brings back", () => {
    const { API_KEY, ...rest } = base.values;
    const removed: VaultBase = { name: "local", values: rest };
    const elsewhere: VaultBase = { name: "local", values: { ...rest, OTHER: API_KEY! } };
    const draft = rename("API_KEY", "TOKEN");
    for (const later of [removed, elsewhere]) {
      expect(overlaps(draft, base, later)).toEqual(["API_KEY"]);
      expect(patchOf(rebaseDraft(draft, base, later), later)).toEqual({ values: { TOKEN: "FAKE_KEY" } });
    }
    const same: VaultBase = { name: "local", values: { ...rest, TOKEN: API_KEY! } };
    expect(overlaps(draft, base, same)).toEqual([]);
    expect(patchOf(rebaseDraft(draft, base, same), same)).toBeNull();
  });

  it("keeps a problem of the draft for its form", () => {
    const twice = addRow(startDraft(base), "DEBUG", "2");
    expect([...draftProblems(rebaseDraft(twice, base, theirs), theirs, [], false).rows.values()]).toEqual(["duplicate_name"]);
  });
});

describe("two entries", () => {
  it("are compared name by name", () => {
    const other = { API_KEY: "FAKE_KEY", DEBUG: "0", EXTRA: "" };
    expect(compareValues(base.values, other)).toEqual([
      { name: "API_KEY", kind: "same" }, { name: "API_URL", kind: "removed" }, { name: "DEBUG", kind: "changed" }, { name: "EXTRA", kind: "added" },
    ]);
    expect(differing(base.values, other)).toEqual({
      names: ["API_URL", "DEBUG", "EXTRA"], before: { API_URL: "http://localhost:4000", DEBUG: "1" }, after: { DEBUG: "0", EXTRA: "" },
    });
  });
});

describe("the list of entries", () => {
  const entry = (name: string, ...variableNames: string[]): VaultEntryDto =>
    ({ entryId: `id-${name}`, name, revision: 1, createdAt: "2026-12-24T10:00:00.000Z", updatedAt: "2026-12-24T10:00:00.000Z", variableNames });
  const entries = [entry("web", "API_URL", "TOKEN"), entry("api", "DATABASE_URL")];

  it("is searched by entry and variable names, with the names found first", () => {
    expect(searchEntries(entries, "").map(found => found.entry.name)).toEqual(["api", "web"]);
    const [found, ...rest] = searchEntries(entries, "WEB token");
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ entry: { name: "web" }, names: ["TOKEN", "API_URL"] });
    expect([...found!.matched]).toEqual(["TOKEN"]);
    expect(searchEntries(entries, "nothing")).toEqual([]);
  });

  it("suggests a free name after a file", () => {
    expect([".env", ".env.local", "web.env", "żółw plik.txt", "---"].map(name => suggestedName(name, []))).toEqual(["env", "local", "web", "w-plik", "env"]);
    expect(suggestedName(".env.local", ["local", "local-2"])).toBe("local-3");
  });
});

it("the name field takes exactly what the contract does", () => {
  expect(["a".repeat(ENTRY_NAME_LENGTH), "a".repeat(ENTRY_NAME_LENGTH + 1)].map(name => entryNameField.safeParse(name).success)).toEqual([true, false]);
});

describe("failures", () => {
  const t = (key: string) => key;
  it("say the Vault's own reason, and never hide that an effect is unknown", () => {
    expect(vaultReadFailureText("unavailable", "vault_unreadable", t)).toBe("vault.reason.unreadable");
    expect(vaultReadFailureText("busy", "server_busy", t)).toBe("vault.read.busy");
    expect(vaultWriteFailureText("conflict", "vault_limit", t)).toBe("vault.reason.limit");
    expect(vaultWriteFailureText("unknown", "vault_unavailable", t)).toBe("projectManage.failure.unknown vault.reason.unavailable");
    expect(vaultWriteFailureText("conflict", "project_archived", t)).toBe("projectManage.failure.conflict projectManage.reason.projectArchived");
  });
});

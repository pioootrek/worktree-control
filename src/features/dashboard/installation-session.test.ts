import { describe, expect, it } from "vitest";

import type { ProjectListItem, ProjectStatusResult, RegistrationSummary, SessionDescription } from "@/features/projects/project-reads-client";
import type { Outcome } from "@/features/projects/read-outcome";
import { completeListing, installationCredential, listedEntries, listedProjects, MAX_LISTED_REGISTRATIONS, needsList, OPEN_ACCESS, projectsToRead, registrationParents, relist, withReadable, withSameRights } from "./installation-session";

const TOKEN = `wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`;

function registration(id: string, extra: object = {}): RegistrationSummary {
  return { registrationId: id, name: `Registry ${id}`, port: 4000, phase: "stopped", worktreePath: null, claim: "none", mappingVersion: 1, ...extra } as RegistrationSummary;
}
/** An entry with its placement, as `project.status` and a parentless list item carry it. */
const detail = (id: string, extra: object = {}) =>
  registration(id, { selectedWorktreePath: null, startedAt: null, managedServer: true, failure: null, repositoryPath: `/r/${id}`, ...extra });
function item(projectId: string | null, name: string, registrations: RegistrationSummary[], registrationsTruncated = false): ProjectListItem {
  return { projectId, name, status: projectId === null ? null : "active", registrations, registrationsTruncated } as ProjectListItem;
}
const status = (projectId: string, registrations: RegistrationSummary[], registrationsTruncated = false): Outcome<ProjectStatusResult> => ({
  ok: true, value: { projectId, name: projectId, status: "active", revision: 1, writable: true, compact: false, registrations, registrationsTruncated } as ProjectStatusResult,
});
const idsOf = (entries: ReadonlyArray<{ registrationId: string }>) => entries.map(entry => entry.registrationId);
const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${String(index).padStart(5, "0")}`);

describe("installationCredential", () => {
  it("maps the open-mode marker to no credential and only an exact installation bearer to a bearer", () => {
    expect(installationCredential(OPEN_ACCESS)).toEqual({ kind: "open" });
    expect(installationCredential(TOKEN)).toEqual({ kind: "installation", token: TOKEN });
  });

  it.each([
    ["a pairing token", "ui-fixture-token"],
    ["an agent token", `wts_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`],
    ["a short installation token", "wsi_fixture-installation"],
    ["an overlong installation token", `${TOKEN}0`],
    ["upper-case hex", TOKEN.toUpperCase().replace("WSI_", "wsi_")],
    ["surrounding space", ` ${TOKEN}`],
    ["an empty value", ""],
  ])("refuses %s", (_label, token) => {
    expect(installationCredential(token)).toBeNull();
  });
});

describe("listedProjects", () => {
  it("names every project by name, also one without a registration, and the registrations of no project last", () => {
    expect(listedProjects([item(null, "Solo", [detail("solo")]), item("k-web", "web", [registration("web"), registration("api")]), item("k-notes", "Notes", [])])
      .map(({ projectId, name, registrationIds }) => [projectId, name, registrationIds])).toEqual([
      ["k-notes", "Notes", []], ["k-web", "web", ["web", "api"]], [null, "Solo", ["solo"]],
    ]);
  });

  it("puts a registration that moved between two pages of the listing under one project", () => {
    expect(listedProjects([item("k-a", "A", [registration("web")]), item("k-b", "B", [registration("web")])]).map(({ registrationIds }) => registrationIds)).toEqual([["web"], []]);
  });
});

describe("registrationParents", () => {
  it("maps every listed registration to its item's project, a parentless one to null, and the first listing wins", () => {
    const parents = registrationParents([
      item("k-web", "Web knowledge", [registration("api"), registration("web")]),
      item("k-empty", "Empty knowledge", []),
      item(null, "Registry solo", [registration("solo")]),
      item("k-late", "Late knowledge", [registration("web")]),
    ]);
    expect([...parents]).toEqual([["api", "k-web"], ["web", "k-web"], ["solo", null]]);
    expect(parents.has("unlisted")).toBe(false);
    expect(registrationParents([]).size).toBe(0);
    expect(idsOf(listedEntries([item("k-web", "Web", [registration("web")]), item(null, "Solo", [detail("solo")]), item("k-late", "Late", [registration("web")])]))).toEqual(["solo", "web"]);
  });

  it("orders the entries by name whatever their case and number, and keeps the registry's order for equal names", () => {
    const named = (id: string, name: string) => registration(id, { name });
    expect(idsOf(listedEntries([
      item("k-b", "B", [named("1", "beta"), named("2", "Alpha 10"), named("3", "same")]), item("k-a", "A", [named("4", "alpha 2"), named("0", "Same")]),
    ]))).toEqual(["4", "2", "1", "3", "0"]);
  });
});

describe("relist", () => {
  it("keeps the detail that still agrees with the list and drops one that does not", () => {
    const previous = [item("k", "K", [detail("same"), detail("started"), detail("claimed"), detail("gone")])];
    const [listed] = relist([item("k", "K", [
      registration("same", { name: "Renamed" }), registration("started", { phase: "running", worktreePath: "/w" }), registration("claimed", { claim: "other" }), registration("new"),
    ])], previous);
    expect(listed.registrations[0]).toMatchObject({ name: "Renamed", repositoryPath: "/r/same" });
    for (const entry of listed.registrations.slice(1)) expect(entry).not.toHaveProperty("failure");
    // Those without a detail are what the refresh reads.
    expect(projectsToRead([listed], new Set())).toEqual(["k"]);
    expect(projectsToRead(relist([item("k", "K", [registration("same")])], previous), new Set())).toEqual([]);
  });

  it("takes a parentless entry's detail from the list itself", () => {
    const previous = [item(null, "Solo", [detail("solo", { startedAt: "2026-01-01T00:00:00Z" })])];
    expect(relist([item(null, "Solo", [detail("solo")])], previous)[0].registrations[0]).toMatchObject({ startedAt: null });
  });
});

describe("withSameRights", () => {
  const described = (rights: Record<string, string[]>, fullAuthority = false) =>
    ({ fullAuthority, projects: Object.entries(rights).map(([projectId, permissions]) => ({ projectId, permissions })) }) as unknown as SessionDescription;
  const previous = [item("k", "K", [detail("kept")]), item("m", "M", [detail("changed")])];
  const before = described({ k: ["project:read", "config:read"], m: ["project:read", "config:read"] });

  it("drops the detail of a project whose rights changed, in either direction, so that its status is read again", () => {
    const now = described({ k: ["config:read", "project:read"], m: ["project:read"] });
    expect(withSameRights(previous, before, now)).toEqual([previous[0]]);
    expect(withSameRights(previous, now, before)).toEqual([previous[0]]);
    const listed = relist([item("k", "K", [registration("kept")]), item("m", "M", [registration("changed")])], withSameRights(previous, before, now));
    expect(projectsToRead(listed, new Set())).toEqual(["m"]);
  });

  it("keeps everything of a session whose rights are the same", () => {
    expect(withSameRights(previous, before, before)).toEqual(previous);
    expect(withSameRights(previous, null, before)).toEqual(previous);
    expect(withSameRights(previous, described({}, true), described({ k: ["project:read"] }, true))).toEqual(previous);
  });
});

describe("withReadable", () => {
  const items = [item("k", "K", [registration("kept")]), item("m", "M", [registration("other")]), item("n", "N", []), item(null, "Solo", [registration("solo")])];
  const now = (extra: object) => ({
    fullAuthority: false, projectsTruncated: false, projects: [{ projectId: "k", permissions: ["project:read"] }, { projectId: "m", permissions: ["secrets:read"] }], ...extra,
  }) as unknown as SessionDescription;

  it("drops every project the session may no longer read, and a registration of no project", () => {
    expect(withReadable(items, now({}))).toEqual([items[0]]);
  });

  it("keeps a project a truncated description does not name, and everything of full authority", () => {
    expect(withReadable(items, now({ projectsTruncated: true }))).toEqual([items[0], items[2]]);
    expect(withReadable(items, now({ fullAuthority: true, projects: [] }))).toEqual(items);
  });
});

describe("projectsToRead", () => {
  const items = [
    item("k-a", "A", [detail("a1"), detail("a2")]), item("k-b", "B", [detail("b1")]), item("k-many", "Many", [detail("m1")], true),
    item("k-bare", "Bare", []), item(null, "Solo", [detail("solo")]),
  ];
  it("names each project of a wanted registration once, and every truncated one", () => {
    expect(projectsToRead(items, new Set(["a1", "a2"]))).toEqual(["k-a", "k-many"]);
    expect(projectsToRead(items, "all")).toEqual(["k-a", "k-b", "k-many"]);
    // A parentless registration has no status to read.
    expect(projectsToRead(items, new Set(["solo"]))).toEqual(["k-many"]);
  });

  it("asks for the list as well for a parentless or an unknown registration", () => {
    expect(needsList(items, new Set(["a1", "b1"]))).toBe(false);
    expect(needsList(items, new Set(["a1", "solo"]))).toBe(true);
    expect(needsList(items, new Set(["added"]))).toBe(true);
    expect(needsList(items, "all")).toBe(true);
  });
});

describe("completeListing", () => {
  it("replaces a project's summaries with its whole status and leaves the others", () => {
    const many = ids("m", 20).map(id => detail(id));
    const small = item("k-small", "Small", [registration("s")]);
    const completed = completeListing([item("k-many", "Many", many.slice(0, 16), true), small, item(null, "Solo", [detail("solo")])], new Map([["k-many", status("k-many", many)]]));
    expect(completed.items.map(entry => [entry.projectId, entry.registrations.length, entry.registrationsTruncated])).toEqual([["k-many", 20, false], ["k-small", 1, false], [null, 1, false]]);
    expect(completed.items[1]).toBe(small);
    expect([completed.incomplete, completed.failures.size]).toEqual([[], 0]);
  });

  it("keeps the list's entries and names the failure with each when the read failed, answered for another project or is incomplete", () => {
    const items = [
      item("k-a", "A", [registration("a")]), item("k-b", "B", [registration("b")], true), item("k-c", "C", [registration("c")]), item("k-d", "D", [registration("d")]),
    ];
    const { items: completed, failures, incomplete } = completeListing(items, new Map<string, Outcome<ProjectStatusResult>>([
      ["k-a", { ok: false, failure: "access" }], ["k-b", { ok: false, failure: "busy" }], ["k-c", status("k-other", [detail("c")])], ["k-d", status("k-d", [detail("d")], true)],
    ]));
    expect(completed).toEqual(items);
    expect([...failures]).toEqual([["a", "access"], ["b", "busy"], ["c", "failed"], ["d", "failed"]]);
    expect(incomplete).toEqual(["B"]);
  });

  it("keeps every registration ID once: one listed under another item stays there and marks the project read", () => {
    const { items: [a, b], incomplete } = completeListing([item("k-a", "A", [registration("a")]), item("k-b", "B", [registration("moved")])],
      new Map([["k-a", status("k-a", [detail("a"), detail("moved")])]]));
    expect([idsOf(a.registrations), idsOf(b.registrations), incomplete]).toEqual([["a"], ["moved"], ["A"]]);
  });

  it("stops at the listing's registration bound", () => {
    const items = [item("k-a", "A", [registration("a00000")], true), item("k-b", "B", [registration("b00000")], true)];
    const all = (prefix: string) => ids(prefix, MAX_LISTED_REGISTRATIONS - 1).map(id => detail(id));
    const { items: [a, b], incomplete } = completeListing(items, new Map([["k-a", status("k-a", all("a"))], ["k-b", status("k-b", all("b"))]]));
    expect([a.registrations.length, b.registrations.length, incomplete]).toEqual([MAX_LISTED_REGISTRATIONS - 1, 1, ["B"]]);
  });
});

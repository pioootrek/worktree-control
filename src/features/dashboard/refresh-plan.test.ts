import { describe, expect, it } from "vitest";

import { EVERYTHING_CHANGED } from "@/features/events/live-changes";
import { eventKinds, type EventKind } from "@/shared/contracts/event-operations";
import { ALL_PROJECTS, type ProjectSection } from "./project-navigation";
import {
  afterGap, covers, EVERYTHING, isIdle, mergePlan, nextReads, NOTHING, NOTHING_UNREAD, ON_FOCUS, passing, planAfter, planFor, SCAN_INTERVAL_MS, scopeSize, selectionOf, shownOf,
  type Demand, type ListedPlan, type RefreshPlan,
} from "./refresh-plan";
import type { InstallationPermission, ProjectPermission, SessionAccess } from "./session-access";

/** The reads a plan asks for, with the registrations of the ones that name some. */
const asked = (request: Partial<RefreshPlan>) => Object.fromEntries(Object.entries(mergePlan(NOTHING, request))
  .filter(([, value]) => value === "all" || value === true || (value instanceof Set && value.size > 0))
  .map(([key, value]) => [key, value instanceof Set ? [...value] : value]));
const change = (kinds: EventKind[], ...registrationIds: string[]) => asked(planFor({ kinds, registrationIds }));

describe("passing", () => {
  it("covers a busy or unavailable controller, never a refusal, a broken answer or a read not made", () => {
    expect((["busy", "unavailable", "access", "failed"] as const).filter(failure => passing({ ok: false, failure }))).toEqual(["busy", "unavailable"]);
    expect([passing({ ok: true }), passing(null), passing(undefined)]).toEqual([false, false, false]);
  });
});

describe("planFor", () => {
  it("reads only what an event names", () => {
    expect(change(["runtime"], "web")).toEqual({ details: ["web"], godotWeb: ["web"], capacity: true });
    expect(change(["logs"], "web")).toEqual({});
    expect(change(["tests"], "web")).toEqual({ runs: ["web"], queue: true });
    expect(change(["storage"], "web")).toEqual({ storage: ["web"] });
    expect(change(["controller"])).toEqual({ queue: true, capacity: true, mcp: true });
    expect(change(["reservation"], "web")).toEqual({ list: true, details: ["web"] });
    expect(change(["runtime", "storage"], "web", "api")).toEqual({ details: ["web", "api"], godotWeb: ["web", "api"], capacity: true, storage: ["web", "api"] });
    expect(change(["storage"])).toEqual({ storage: "all" });
  });

  it("scans Git for no event: a changed topology or metadata only marks the lists of the registrations named", () => {
    for (const kind of eventKinds) {
      const { worktrees, presets, outdated } = change([kind], "web");
      expect([kind, worktrees, presets, outdated]).toEqual([kind, undefined, undefined, kind === "topology" || kind === "metadata" ? ["web"] : undefined]);
    }
    // A change of the registry names no registration: the list tells which ones came or went.
    expect(change(["topology"])).toEqual({ list: true, details: "all" });
    for (const key of ["worktrees", "presets", "outdated"]) expect(asked(ON_FOCUS)).not.toHaveProperty(key);
  });

  it("reads every kind after changes that may have been missed", () => {
    expect({ ...mergePlan(NOTHING, planFor(EVERYTHING_CHANGED)), list: true }).toEqual(EVERYTHING);
    // A list no scan was started for is read as it is now anyway, with the sizes of its trees.
    expect(asked(afterGap(["web"]))).toEqual({ ...asked(EVERYTHING), outdated: ["web"], storage: ["web"] });
  });
});

describe("planAfter", () => {
  it("reads what the session's own request changed, without a worktree scan", () => {
    expect(asked(planAfter("capacity.set", null))).toEqual({ capacity: true });
    expect(asked(planAfter("storage.cache_delete", "web"))).toEqual({ storage: ["web"] });
    expect(asked(planAfter("godot_web.rebuild", "web"))).toEqual({ godotWeb: ["web"] });
    expect(asked(planAfter("godot_web.configure", "web"))).toEqual({ details: ["web"], configuration: ["web"], presets: ["web"], godotWeb: ["web"] });
  });
});

describe("mergePlan", () => {
  it("joins scopes without changing either plan", () => {
    const first = mergePlan(NOTHING, { details: new Set(["a"]) });
    const both = mergePlan(first, { details: new Set(["b"]), queue: true });
    expect(asked(both)).toEqual({ details: ["a", "b"], queue: true });
    expect(asked(first)).toEqual({ details: ["a"] });
    expect(mergePlan(both, { details: "all" }).details).toBe("all");
    expect([isIdle(NOTHING), isIdle(first), covers("all", "x"), covers(first.details, "x"), scopeSize("all")]).toEqual([true, false, true, false, Infinity]);
  });
});

// What is read now ------------------------------------------------------------------------------------------------------

const IDS = ["api", "solo", "web"];
const NOW = 1_000_000;
const FULL: SessionAccess = { limited: false, accountId: null, installation: () => "allowed", project: () => "allowed", onProject: () => "allowed", any: () => "allowed", configuration: () => { throw new Error("unused"); } };
/** An account with `permissions` on every project but the one of `solo`, which has none. */
const may = (permissions: ProjectPermission[], installation: InstallationPermission[] = []): SessionAccess => ({
  ...FULL,
  installation: permission => (installation.includes(permission) ? "allowed" : "denied"),
  project: (id, permission) => (id !== "solo" && permissions.includes(permission) ? "allowed" : "denied"),
  any: permission => (permissions.includes(permission) ? "allowed" : "denied"),
});
const view = (section: ProjectSection, selected: string | null = "web", extra: Partial<Demand> = {}): Demand => ({ section, all: false, selected, testForm: null, ...extra });
const ALL = { all: true, selected: null };

function pass(request: Partial<RefreshPlan>, demand: Demand, options: { unread?: ListedPlan; access?: SessionAccess; added?: string[]; scanned?: Record<string, number> } = {}) {
  const result = nextReads(mergePlan(NOTHING, request), options.unread ?? NOTHING_UNREAD, {
    access: options.access ?? FULL, demand, ids: IDS, added: new Set(options.added), scannedAt: new Map(Object.entries(options.scanned ?? {})), now: NOW,
  });
  // The marks themselves are no request.
  return { ...result, reads: asked({ ...result.read, outdated: NOTHING.outdated }) };
}
const start = (demand: Demand, access?: SessionAccess) => pass(EVERYTHING, demand, { added: IDS, ...(access ? { access } : {}) });
const INSTALLATION = { list: true, queue: true, capacity: true, mcp: true };

describe("selectionOf", () => {
  it("takes the first wanted registration that is listed, or all of them", () => {
    expect(selectionOf(["web", "api"], IDS)).toEqual({ all: false, selected: "web" });
    expect(selectionOf(["gone", "web"], IDS)).toEqual({ all: false, selected: "web" });
    expect(selectionOf(["gone", ALL_PROJECTS], IDS)).toEqual(ALL);
    expect(selectionOf(["gone"], IDS)).toEqual({ all: false, selected: null });
    expect(selectionOf([ALL_PROJECTS], [])).toEqual(ALL);
  });
});

describe("shownOf", () => {
  it("falls back to the first registration when the selected one is not listed", () => {
    expect([shownOf(view("tests"), IDS), shownOf(view("tests", null), IDS), shownOf(view("tests", "gone"), IDS), shownOf(view("tests"), []), shownOf(ALL, IDS)])
      .toEqual([["web"], ["api"], ["api"], [], IDS]);
  });
});

describe("nextReads", () => {
  it.each([
    ["worktrees", { configuration: ["web"], worktrees: ["web"], storage: ["web"], godotWeb: ["web"] }],
    ["tests", { worktrees: ["web"], runs: ["web"] }],
    ["analysis", {}],
    ["resources", { configuration: ["web"], worktrees: ["web"], storage: ["web"], runs: ["web"] }],
    ["logs", { configuration: ["web"] }],
    ["vault", {}],
    ["exports", {}],
    ["backups", {}],
    ["workers", {}],
    ["knowledge", {}],
    ["configuration", { configuration: ["web"], godotWeb: ["web"] }],
    ["system", {}],
    ["accounts", {}],
    ["roles", {}],
    ["security", {}],
  ] as const)("starts %s with the list, every status and only what the view shows of the selection", (section, own) => {
    expect(start(view(section)).reads).toEqual({ ...INSTALLATION, details: IDS, ...own });
  });

  it("reads all registrations in the view of all projects, and no Godot preview", () => {
    expect(start(view("worktrees", null, ALL)).reads).toEqual({ ...INSTALLATION, details: IDS, configuration: IDS, worktrees: IDS, storage: IDS });
  });

  it("reads no registration for Configuration before one is chosen", () => {
    expect(start(view("configuration", null, ALL)).reads).toEqual({ ...INSTALLATION, details: IDS });
  });

  it("reads what another view or selection shows once, when it opens", () => {
    const started = start(view("worktrees"));
    const tests = pass({ opened: true }, view("tests"), { unread: started.unread, scanned: { web: NOW } });
    expect(tests.reads).toEqual({ opened: true, runs: ["web"] });
    const api = pass({ opened: true }, view("worktrees", "api"), { unread: tests.unread, scanned: { web: NOW } });
    expect(api.reads).toEqual({ opened: true, configuration: ["api"], worktrees: ["api"], storage: ["api"], godotWeb: ["api"] });
    const back = pass({ opened: true }, view("worktrees"), { unread: api.unread, scanned: { web: NOW, api: NOW } });
    expect(back.reads).toEqual({ opened: true });
  });

  it("marks what an event names and no view shows, and reads it when it is shown", () => {
    const event = pass({ runs: new Set(["api"]), storage: new Set(["api", "web"]) }, view("worktrees"));
    expect(event.reads).toEqual({ storage: ["web"] });
    expect(pass({ opened: true }, view("resources", "api"), { unread: event.unread }).reads).toEqual({ opened: true, storage: ["api"], runs: ["api"] });
  });

  it("scans the selected registration for an event once a minute, and the last event of the minute still counts", () => {
    const outdated = { outdated: new Set(["web", "api"]) };
    const early = pass(outdated, view("worktrees"), { scanned: { web: NOW - 20_000, api: 0 } });
    expect([early.reads, early.wait]).toEqual([{}, SCAN_INTERVAL_MS - 20_000]);
    const late = pass({}, view("worktrees"), { unread: early.unread, scanned: { web: NOW - SCAN_INTERVAL_MS, api: 0 } });
    expect([late.reads, late.wait]).toEqual([{ worktrees: ["web"] }, null]);
    // The other registration was only marked: opening it reads its list at once.
    expect(pass({ opened: true }, view("worktrees", "api"), { unread: late.unread, scanned: { web: NOW, api: NOW - 1 } }).reads).toEqual({ opened: true, worktrees: ["api"] });
  });

  it("scans the selected registration for an event in the views that compare with its worktrees", () => {
    for (const section of ["worktrees", "tests", "resources"] as const) {
      expect(pass({ outdated: "all" }, view(section), { scanned: { web: 0, api: 0, solo: 0 } }).reads).toEqual({ worktrees: ["web"] });
    }
  });

  it("never scans for an event in another view or in the view of all projects, whose next opening does", () => {
    const old = { web: 0, api: 0, solo: 0 };
    for (const demand of [view("logs"), view("analysis"), view("tests", null, ALL), view("worktrees", null, ALL)]) {
      const event = pass({ outdated: "all" }, demand, { scanned: old });
      expect([event.reads, event.wait]).toEqual([{}, null]);
      expect(pass({ opened: true }, view("worktrees", null, ALL), { unread: event.unread, scanned: old }).reads).toEqual({ opened: true, worktrees: IDS });
    }
    // A registration added meanwhile was never read.
    expect(pass({ list: true }, view("worktrees", null, ALL), { added: ["api"], scanned: { web: 0, solo: 0 } }).reads).toMatchObject({ worktrees: ["api"] });
  });

  it("scans where the user asks, in any view", () => {
    expect(pass({ worktrees: new Set(["api"]) }, view("tests")).reads).toEqual({ worktrees: ["api"] });
  });

  it("reads the presets when a test form opens, not for an event while it is open", () => {
    const form = view("tests", "web", { testForm: "api" });
    const opened = pass({ opened: true }, form, { unread: start(view("tests")).unread });
    expect(opened.reads).toEqual({ opened: true, configuration: ["api"], presets: ["api"] });
    const scanned = { web: NOW };
    const event = pass({ outdated: "all" }, form, { unread: opened.unread, scanned });
    expect(event.reads).toEqual({});
    // The session's own change of the assignments is read at once.
    expect(pass({ presets: new Set(["api"]) }, form, { unread: event.unread, scanned }).reads).toEqual({ presets: ["api"] });
    expect(pass({ opened: true }, form, { unread: event.unread, scanned }).reads).toEqual({ opened: true, worktrees: ["web"], presets: ["api"] });
  });

  const reader: ProjectPermission[] = ["project:read", "logs:read", "storage:read", "config:read", "tests:read"];
  it.each([
    ["a reader", may(reader), { list: true, queue: true, capacity: true, details: ["api", "web"], configuration: ["web"], worktrees: ["web"], storage: ["web"], runs: ["web"] }],
    ["an administrator", may(reader, ["capacity:read", "diagnostics:read"]), { ...INSTALLATION, details: ["api", "web"], configuration: ["web"], worktrees: ["web"], storage: ["web"], runs: ["web"] }],
    ["a role without tests and sizes", may(["project:read", "config:read"]), { list: true, queue: true, capacity: true, details: ["api", "web"], configuration: ["web"], worktrees: ["web"] }],
    ["the secrets role", may(["secrets:read", "secrets:write"]), { list: true }],
  ])("asks for nothing that %s may not read", (_role, access, expected) => {
    expect(start(view("resources"), access).reads).toEqual(expected);
  });

  it("asks for an unknown permission, and for a denied read once it is allowed", () => {
    const unknown: SessionAccess = { ...FULL, installation: () => "unknown", project: () => "unknown", any: () => "unknown" };
    expect(start(view("tests"), unknown).reads).toEqual({ ...INSTALLATION, details: IDS, worktrees: ["web"], runs: ["web"] });

    const denied = start(view("tests"), may(["project:read"]));
    expect(denied.reads).not.toHaveProperty("runs");
    const still = pass({ list: true }, view("tests"), { unread: denied.unread, access: may(["project:read"]) });
    expect(still.reads).toEqual({ list: true });
    const granted = pass({ list: true }, view("tests"), { unread: still.unread, access: may(["project:read", "tests:read"], ["diagnostics:read"]) });
    expect(granted.reads).toEqual({ list: true, mcp: true, runs: ["web"] });
  });

  it("reads again what a revocation cleared, once the right is back", () => {
    const full = may(["project:read", "tests:read"], ["capacity:read", "diagnostics:read"]);
    const read = start(view("tests"), full);
    const kept = pass({ list: true }, view("tests"), { unread: read.unread, access: full });
    expect(kept.reads).toEqual({ list: true });

    const revoked = pass({ list: true }, view("tests"), { unread: kept.unread, access: may(["secrets:read"]) });
    expect(revoked.reads).toEqual({ list: true });
    const back = pass({ list: true }, view("tests"), { unread: revoked.unread, access: full, scanned: { web: NOW } });
    expect(back.reads).toMatchObject({ ...INSTALLATION, runs: ["web"] });
    // Once is enough.
    expect(pass({ list: true }, view("tests"), { unread: back.unread, access: full, scanned: { web: NOW } }).reads).toEqual({ list: true });
  });
});

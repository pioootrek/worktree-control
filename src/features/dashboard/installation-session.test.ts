import { describe, expect, it, vi } from "vitest";

import type { ControllerDashboardResponse, ProjectSnapshot } from "@/shared/contracts";
import { ProjectReadError, type ProjectListItem, type ProjectStatusResult, type RegistrationSummary, type SessionDescription } from "@/features/projects/project-reads-client";
import { aggregateMatchesSession, expandTruncated, installationCredential, joinRegistry, MAX_CLAIM_DETAIL_PROJECTS, MAX_LISTED_REGISTRATIONS, OPEN_ACCESS, readClaimDetails, registrationParents } from "./installation-session";

const TOKEN = `wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`;

function snapshot(id: string, name = `Snapshot ${id}`, port = 3000): ProjectSnapshot {
  return {
    project: { id, name, port } as ProjectSnapshot["project"],
    runtime: { phase: "stopped" } as ProjectSnapshot["runtime"],
    reservation: null, worktrees: [{ path: `/w/${id}`, head: "abc1234", shortHead: "abc1234", branch: "main", detached: false, locked: false, prunable: false, dirty: true }],
    storage: [], testPresets: [], testRuns: [],
  };
}
function registration(id: string, name = `Registry ${id}`, port = 4000): RegistrationSummary {
  return { registrationId: id, name, port, phase: "stopped", worktreePath: null, claim: "none" } as RegistrationSummary;
}
function item(projectId: string | null, name: string, registrations: RegistrationSummary[], registrationsTruncated = false): ProjectListItem {
  return { projectId, name, status: projectId === null ? null : "active", registrations, registrationsTruncated } as ProjectListItem;
}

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

describe("joinRegistry", () => {
  it("joins by registration ID with the registry's name and port and keeps the aggregate's other fields", () => {
    const aggregate = [snapshot("web", "Aggregate Web", 3000), snapshot("api"), snapshot("solo")];
    const { projects, incomplete } = joinRegistry([
      item("k-web", "Web knowledge", [registration("api"), registration("web", "Registry Web", 3100)]),
      item("k-empty", "Empty knowledge", []),
      item(null, "Registry solo", [registration("solo")]),
    ], aggregate);
    expect(projects.map(entry => [entry.project.id, entry.project.name, entry.project.port])).toEqual([
      ["web", "Registry Web", 3100], ["api", "Registry api", 4000], ["solo", "Registry solo", 4000],
    ]);
    // Worktree safety metadata comes from the aggregate, unchanged.
    expect(projects[0]!.worktrees).toBe(aggregate[0]!.worktrees);
    expect(incomplete).toEqual([]);
    // The Knowledge project's own ID is never a join key.
    expect(joinRegistry([item("web", "Knowledge named web", [])], [snapshot("web")]).projects).toEqual([]);
  });

  it("drops unlisted snapshots and reports truncated projects and listed registrations without a snapshot", () => {
    const { projects, incomplete } = joinRegistry([
      item("k-many", "Many knowledge", [registration("a")], true),
      item(null, "Registry late", [registration("late")]),
    ], [snapshot("a"), snapshot("hidden"), snapshot("a")]);
    expect(projects.map(entry => entry.project.id)).toEqual(["a"]);
    expect(incomplete).toEqual(["Many knowledge", "Registry late"]);
  });

  it("is empty and complete for an empty registry whatever the aggregate holds", () => {
    expect(joinRegistry([], [snapshot("web")])).toEqual({ projects: [], incomplete: [] });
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
  });
});

describe("aggregateMatchesSession", () => {
  const session = { mode: "token" } as SessionDescription;
  const aggregate = (mode?: "open" | "token") => ({ projects: [], ...(mode ? { authentication: { mode, listen: "127.0.0.1:1" } } : {}) }) as unknown as ControllerDashboardResponse;
  it("accepts the same mode or no authentication block and refuses another mode", () => {
    expect(aggregateMatchesSession(session, aggregate("token"))).toBe(true);
    expect(aggregateMatchesSession(session, aggregate())).toBe(true);
    expect(aggregateMatchesSession(session, aggregate("open"))).toBe(false);
  });
});

describe("expandTruncated", () => {
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => registration(`${prefix}${String(index).padStart(5, "0")}`));
  const status = (projectId: string, registrations: RegistrationSummary[], registrationsTruncated = false) =>
    ({ projectId, name: projectId, status: "active", revision: 1, writable: true, compact: true, registrations, registrationsTruncated }) as ProjectStatusResult;
  const options = { stopped: () => false, fatal: (cause: unknown) => cause instanceof ProjectReadError && cause.status === 401 };

  it("reads only truncated projects, one at a time in list order, and replaces their registrations", async () => {
    const many = ids("m", 20);
    const reads: string[] = [];
    let active = 0;
    const read = vi.fn(async (projectId: string) => {
      expect(active).toBe(0);
      active += 1;
      reads.push(projectId);
      await Promise.resolve();
      active -= 1;
      return status(projectId, projectId === "k-many" ? many : ids("o", 17));
    });
    const items = [
      item("k-many", "Many", many.slice(0, 16), true),
      item("k-small", "Small", [registration("s")]),
      item(null, "Solo", [registration("solo")]),
      item("k-bare", "Bare", []),
      item("k-other", "Other", ids("o", 16), true),
    ];
    const result = await expandTruncated(items, read, options);
    expect(reads).toEqual(["k-many", "k-other"]);
    expect(result!.map(entry => [entry.projectId, entry.registrations.length, entry.registrationsTruncated])).toEqual([
      ["k-many", 20, false], ["k-small", 1, false], [null, 1, false], ["k-bare", 0, false], ["k-other", 17, false],
    ]);
    const joined = joinRegistry(result!, result!.flatMap(entry => entry.registrations.map(summary => snapshot(summary.registrationId))));
    expect(joined.incomplete).toEqual([]);
    expect(joined.projects).toHaveLength(20 + 1 + 1 + 17);
  });

  it("keeps the list's registrations and stays truncated when the read fails, answers for another project or is incomplete", async () => {
    const listed = ids("a", 16);
    const items = [item("k-a", "A", listed, true), item("k-b", "B", ids("b", 16), true), item("k-c", "C", ids("c", 16), true)];
    const read = async (projectId: string) => {
      if (projectId === "k-a") throw new ProjectReadError(403, "project_forbidden", "forbidden", "none");
      if (projectId === "k-b") return status("k-other", ids("b", 18));
      return status("k-c", ids("c", 16), true);
    };
    const result = await expandTruncated(items, read, options);
    expect(result).toEqual(items);
    expect(result![0]!.registrations).toBe(listed);
  });

  it("rethrows a fatal failure and resolves null once stopped", async () => {
    const items = [item("k-a", "A", ids("a", 16), true), item("k-b", "B", ids("b", 16), true)];
    const refused = new ProjectReadError(401, "unauthenticated", "unauthenticated", "reauthenticate");
    await expect(expandTruncated(items, async () => { throw refused; }, options)).rejects.toBe(refused);
    let stopped = false;
    const read = vi.fn(async (projectId: string) => { stopped = true; return status(projectId, ids("a", 17)); });
    expect(await expandTruncated(items, read, { ...options, stopped: () => stopped })).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps every registration ID once: one listed under another item stays there and marks the expanded project", async () => {
    const items = [item("k-a", "A", ids("a", 16), true), item("k-b", "B", [registration("moved")])];
    const result = await expandTruncated(items, async () => status("k-a", [...ids("a", 17), registration("moved")]), options);
    expect(result![0]!.registrations.map(entry => entry.registrationId)).not.toContain("moved");
    expect(result![0]!.registrationsTruncated).toBe(true);
    expect(result![1]!.registrations.map(entry => entry.registrationId)).toEqual(["moved"]);
  });

  it("stops expanding at the listing's registration bound", async () => {
    const items = [item("k-a", "A", ids("a", 16), true), item("k-b", "B", ids("b", 16), true)];
    const read = vi.fn(async (projectId: string) => status(projectId, ids(projectId === "k-a" ? "a" : "b", MAX_LISTED_REGISTRATIONS)));
    const result = await expandTruncated(items, read, options);
    expect(read).toHaveBeenCalledTimes(1);
    expect(result).toEqual(items);
  });
});

describe("readClaimDetails", () => {
  const claimed = (id: string) => ({ ...registration(id), claim: "other" }) as RegistrationSummary;
  const detailed = (id: string) => ({ ...registration(id), claim: "other", selectedWorktreePath: null, startedAt: null, managedServer: false }) as unknown as ProjectStatusResult["registrations"][number];
  const statusOf = (projectId: string, registrations: ProjectStatusResult["registrations"], compact = false) => ({ projectId, compact, registrations }) as unknown as ProjectStatusResult;
  const options = { stopped: () => false, fatal: () => false };

  it("reads one detail status per project that holds a claim, and none for the others", async () => {
    const read = vi.fn(async (projectId: string) => statusOf(projectId, [detailed("r1")]));
    const details = await readClaimDetails([
      item("p-claimed", "Claimed", [claimed("r1"), registration("r2")]),
      item("p-free", "Free", [registration("r3")]),
      item(null, "Parentless", [claimed("loose")]),
    ], read, options);
    expect(read.mock.calls.map(call => call[0])).toEqual(["p-claimed"]);
    expect([...details!.keys()]).toEqual(["r1"]);
  });

  it("keeps only detail entries of registrations the list showed, and ignores a compact or foreign answer", async () => {
    const read = vi.fn(async (projectId: string) => (projectId === "p1"
      ? statusOf("p1", [detailed("r1"), detailed("stranger")])
      : projectId === "p2" ? statusOf("p2", [detailed("r2")], true) : statusOf("other", [detailed("r3")])));
    const details = await readClaimDetails([
      item("p1", "One", [claimed("r1")]), item("p2", "Two", [claimed("r2")]), item("p3", "Three", [claimed("r3")]),
    ], read, options);
    expect([...details!.keys()]).toEqual(["r1"]);
  });

  it("leaves a project whose read failed without detail, and ends on a fatal failure or a replaced session", async () => {
    const failing = vi.fn(async (projectId: string) => {
      if (projectId === "p1") throw new ProjectReadError(503, "unavailable");
      return statusOf(projectId, [detailed("r2")]);
    });
    const list = [item("p1", "One", [claimed("r1")]), item("p2", "Two", [claimed("r2")])];
    expect([...(await readClaimDetails(list, failing, options))!.keys()]).toEqual(["r2"]);
    await expect(readClaimDetails(list, failing, { stopped: () => false, fatal: () => true })).rejects.toBeInstanceOf(ProjectReadError);
    const never = vi.fn(async (projectId: string) => statusOf(projectId, []));
    expect(await readClaimDetails(list, never, { stopped: () => true, fatal: () => false })).toBeNull();
    expect(never).not.toHaveBeenCalled();
  });

  it("reads at most the bounded number of projects", async () => {
    const read = vi.fn(async (projectId: string) => statusOf(projectId, []));
    const many = Array.from({ length: MAX_CLAIM_DETAIL_PROJECTS + 5 }, (_, index) => item(`p${index}`, `P${index}`, [claimed(`r${index}`)]));
    await readClaimDetails(many, read, options);
    expect(read).toHaveBeenCalledTimes(MAX_CLAIM_DETAIL_PROJECTS);
  });
});

import { describe, expect, it } from "vitest";

import type { ControllerDashboardResponse, ProjectSnapshot } from "@/shared/contracts";
import type { ProjectListItem, RegistrationSummary, SessionDescription } from "@/features/projects/project-reads-client";
import { aggregateMatchesSession, installationCredential, joinRegistry, OPEN_ACCESS } from "./installation-session";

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

describe("aggregateMatchesSession", () => {
  const session = { mode: "token" } as SessionDescription;
  const aggregate = (mode?: "open" | "token") => ({ projects: [], ...(mode ? { authentication: { mode, listen: "127.0.0.1:1" } } : {}) }) as unknown as ControllerDashboardResponse;
  it("accepts the same mode or no authentication block and refuses another mode", () => {
    expect(aggregateMatchesSession(session, aggregate("token"))).toBe(true);
    expect(aggregateMatchesSession(session, aggregate())).toBe(true);
    expect(aggregateMatchesSession(session, aggregate("open"))).toBe(false);
  });
});

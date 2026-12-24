import { describe, expect, it } from "vitest";

import type { ProjectPermission } from "@/features/dashboard/session-access";
import { emptyView, type RegistrationView } from "./registry-claims";
import { worktreeActions } from "./worktree-actions";

type Input = Parameters<typeof worktreeActions>[0];
const HERE = "/repo/here";
const EVERYTHING = { project: () => "allowed" as const };
const only = (...permissions: ProjectPermission[]): Input["access"] => ({
  project: (_id, permission) => (permissions.includes(permission) ? "allowed" : "denied"),
});

function input({ phase = "stopped", at = null, launchPreset = "node", ...rest }: {
  phase?: string; at?: string | null; launchPreset?: string | null; prunable?: boolean; view?: Partial<RegistrationView>;
  access?: Input["access"]; busy?: boolean; ready?: boolean;
} = {}): Input {
  return {
    snapshot: {
      project: { id: "web" }, runtime: { phase, worktreePath: at }, configuration: launchPreset === null ? null : { launchPreset },
    } as unknown as Input["snapshot"],
    worktree: { path: HERE, prunable: rest.prunable ?? false },
    view: { ...emptyView("web"), ...rest.view },
    access: rest.access ?? EVERYTHING, busy: rest.busy ?? false, ready: rest.ready ?? true,
  };
}
/** The offered actions, a disabled one in brackets. */
const offered = (options?: Parameters<typeof input>[0]) => worktreeActions(input(options)).map(({ id, disabled }) => (disabled ? `(${id})` : id));
const action = (id: string, options?: Parameters<typeof input>[0]) => worktreeActions(input(options)).find(item => item.id === id);

const RUNNING_HERE = { phase: "running", at: HERE };
const OWN = { relation: "own", claimWorktreePath: HERE } as const;
const OTHER = { relation: "other", claimWorktreePath: HERE } as const;

describe("worktreeActions", () => {
  it("offers what the server's state allows, led by the row's own button", () => {
    expect(offered()).toEqual(["start", "acquire"]);
    expect(offered({ phase: "failed", at: HERE })).toEqual(["start", "acquire"]);
    expect(offered({ phase: "running", at: "/repo/other" })).toEqual(["switch", "acquire"]);
    expect(offered(RUNNING_HERE)).toEqual(["open", "restart", "stop", "acquire"]);
    expect(offered({ launchPreset: "none" })).toEqual(["acquire"]);
    // An unknown configuration keeps the server actions, but not a guess of the protocol.
    expect(offered({ launchPreset: null })).toEqual(["start", "acquire"]);
    expect(action("open", { ...RUNNING_HERE, launchPreset: null })).toMatchObject({ disabled: true, reason: "row.openProtocolUnknown" });
  });

  it("confirms what a running server or another holder feels", () => {
    const confirmed = (options: Parameters<typeof input>[0]) => worktreeActions(input(options)).filter(({ confirm }) => confirm).map(({ id }) => id);
    expect(confirmed(RUNNING_HERE)).toEqual(["restart", "stop"]);
    expect(confirmed({ phase: "running", at: "/repo/other" })).toEqual(["switch"]);
    expect(confirmed({ ...RUNNING_HERE, view: OTHER })).toEqual(["restart", "stop", "force-stop", "force-release"]);
    expect(confirmed({ view: OWN })).toEqual([]);
  });

  it("disables what cannot be sent now", () => {
    expect(offered({ busy: true })).toEqual(["(start)", "(acquire)"]);
    expect(offered({ ready: false })).toEqual(["(start)", "(acquire)"]);
    expect(offered({ prunable: true })).toEqual(["(start)", "(acquire)"]);
    // Opening sends nothing.
    expect(offered({ ...RUNNING_HERE, ready: false })).toEqual(["open", "(restart)", "(stop)", "(acquire)"]);
  });

  it("says why an action is not possible now, and nothing about one that is", () => {
    const reasons = (options?: Parameters<typeof input>[0]) => Object.fromEntries(worktreeActions(input(options)).map(({ id, reason }) => [id, reason]));
    expect(reasons(RUNNING_HERE)).toEqual({ open: null, restart: null, stop: null, acquire: null });
    expect(reasons({ ...RUNNING_HERE, busy: true })).toEqual({ open: "row.reasonBusy", restart: "row.reasonBusy", stop: "row.reasonBusy", acquire: "row.reasonBusy" });
    expect(reasons({ ready: false })).toEqual({ start: "row.reasonNotReady", acquire: "row.reasonNotReady" });
    expect(reasons({ prunable: true, busy: true })).toEqual({ start: "row.reasonPrunable", acquire: "row.reasonPrunable" });
    // A claim outlives the action under way, so it is the reason that is named.
    expect(reasons({ busy: true, view: { ...OTHER, claimWorktreePath: "/repo/other" } })).toEqual({ start: "row.reserved", acquire: "row.reserved" });
    expect(reasons({ view: { ...OWN, claimWorktreePath: "/repo/other" } })).toEqual({ start: null, acquire: "row.reasonClaimElsewhere" });
    expect(reasons({ view: { archived: true } })).toEqual({ start: null, acquire: "row.reasonArchived" });
    expect(reasons({ view: OWN, busy: true })).toEqual({ start: "row.reasonBusy", renew: "row.reasonBusy", release: "row.reasonBusy" });
  });

  it("keeps the own claim's actions, and only its release in an archived project", () => {
    expect(offered({ view: OWN })).toEqual(["start", "renew", "release"]);
    expect(offered({ view: { ...OWN, archived: true } })).toEqual(["start", "release"]);
    expect(offered({ view: { ...OWN, claimWorktreePath: "/repo/other" } })).toEqual(["start", "(acquire)"]);
    expect(offered({ view: { archived: true } })).toEqual(["start", "(acquire)"]);
  });

  it("leaves an administrator the forced actions on another session's claim", () => {
    expect(offered({ ...RUNNING_HERE, view: OTHER })).toEqual(["open", "(restart)", "(stop)", "force-stop", "force-release"]);
    expect(offered({ phase: "stopping", at: HERE, view: OTHER, busy: true })).toEqual(["(start)", "(force-stop)", "(force-release)"]);
    expect(offered({ view: { ...OTHER, claimWorktreePath: "/repo/other" } })).toEqual(["(start)", "(acquire)"]);
    expect(action("start", { view: OTHER })?.reason).toBe("row.reserved");
  });

  it("leaves out what the session may not do", () => {
    const reader = only("project:read", "config:read");
    const operator = only("project:read", "config:read", "runtime:control", "claims:manage");
    expect(offered({ access: reader })).toEqual([]);
    expect(offered({ ...RUNNING_HERE, access: reader })).toEqual(["open"]);
    expect(offered({ ...RUNNING_HERE, access: operator })).toEqual(["open", "restart", "stop", "acquire"]);
    expect(offered({ ...RUNNING_HERE, access: operator, view: OTHER })).toEqual(["open", "(restart)", "(stop)", "(acquire)"]);
    expect(offered({ access: only("runtime:control") })).toEqual(["start"]);
    expect(offered({ access: only("claims:manage"), view: OWN })).toEqual(["renew", "release"]);
    // The controller decides what the page does not know.
    expect(offered({ access: { project: () => "unknown" } })).toEqual(["start", "acquire"]);
  });
});

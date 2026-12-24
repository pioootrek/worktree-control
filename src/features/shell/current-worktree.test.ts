import { describe, expect, it } from "vitest";

import { EMPTY_RESOURCES } from "@/features/runtime/defaults";
import { emptyView, type RegistrationView } from "@/features/projects/registry-claims";
import type { DiscoveredWorktree } from "@/shared/contracts/operations";

import { currentWorktree } from "./current-worktree";

type Shown = Parameters<typeof currentWorktree>[1][number];
const tree = (path: string) => ({ path, branch: path.slice(1) }) as DiscoveredWorktree;

function registration(id: string, running: string | null = null): Shown {
  return {
    project: { id, name: id, port: 3000, repositoryPath: null, selectedWorktreePath: null },
    runtime: { phase: running ? "running" : "stopped", worktreePath: running, startedAt: null, failure: null, resources: EMPTY_RESOURCES },
    worktrees: [tree("/a"), tree("/b")],
  };
}
const free = (id: string) => emptyView(id);
const claimed = (relation: RegistrationView["relation"]) => (id: string): RegistrationView => ({ ...emptyView(id), relation, claimWorktreePath: "/b" });

describe("the worktree the palette acts on", () => {
  it("is the one the user pointed at, while it is listed", () => {
    const shown = [registration("web", "/a")];
    expect(currentWorktree({ registrationId: "web", path: "/b" }, shown, free)).toEqual({ registrationId: "web", path: "/b" });
    expect(currentWorktree({ registrationId: "web", path: "/gone" }, shown, free)).toEqual({ registrationId: "web", path: "/a" });
    expect(currentWorktree({ registrationId: "other", path: "/b" }, shown, free)).toEqual({ registrationId: "web", path: "/a" });
  });

  it("is the running one before the claimed one", () => {
    expect(currentWorktree(null, [registration("web", "/a")], claimed("own"))).toEqual({ registrationId: "web", path: "/a" });
    expect(currentWorktree(null, [registration("web")], claimed("own"))).toEqual({ registrationId: "web", path: "/b" });
  });

  it("is none when nothing runs and the claim is another session's", () => {
    expect(currentWorktree(null, [registration("web")], claimed("other"))).toBeNull();
    expect(currentWorktree(null, [registration("web")], free)).toBeNull();
  });

  it("is never guessed among several projects", () => {
    expect(currentWorktree(null, [registration("web", "/a"), registration("api", "/a")], free)).toBeNull();
    expect(currentWorktree(null, [registration("web"), registration("api")], claimed("own"))).toBeNull();
    expect(currentWorktree(null, [registration("web", "/a"), registration("api")], free)).toEqual({ registrationId: "web", path: "/a" });
  });
});

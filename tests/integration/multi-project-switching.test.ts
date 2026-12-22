import { afterEach, describe, expect, it } from "vitest";

import type { RuntimeReceipt } from "../../src/shared/contracts/runtime-results";
import { endpointIdentity, startControllerFixture, type ControllerFixture } from "../support/controller-fixture";

interface Dashboard {
  projects: Array<{ project: { id: string; selectedWorktreePath: string | null }; runtime: { phase: string; worktreePath: string | null } }>;
}

describe("real multi-project switching", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("switches one of three real Git projects without restarting the others or changing ports", async () => {
    fixture = await startControllerFixture(3);
    const f = fixture;
    // The runtime operations of the installation, unclaimed (D3-5; the legacy project operation route is retired).
    const runtime = async (operation: "runtime.start" | "runtime.switch", registrationId: string, worktreePath: string) => {
      const result = await f.operation<RuntimeReceipt>(operation, { registrationId, worktreePath });
      expect(result, operation).toMatchObject({ status: 200, body: { registrationId, outcome: "completed", runtime: { phase: "running", worktreePath } } });
    };
    for (const project of fixture.projects) await runtime("runtime.start", project.id, project.main);
    const before = await Promise.all(fixture.projects.map((project) => endpointIdentity(project)));

    const target = fixture.projects[0]!;
    await runtime("runtime.switch", target.id, target.alternate);
    const after = await Promise.all(fixture.projects.map((project) => endpointIdentity(project)));

    expect(after[0]).toMatchObject({ identity: `${target.name}:alternate` });
    expect(after[0]!.boot).not.toBe(before[0]!.boot);
    expect(after.slice(1)).toEqual(before.slice(1));
    const dashboard = await fixture.request<Dashboard>("/api/dashboard");
    expect(dashboard.projects).toHaveLength(3);
    expect(dashboard.projects.find(({ project }) => project.id === target.id)).toMatchObject({
      project: { selectedWorktreePath: target.alternate },
      runtime: { phase: "running", worktreePath: target.alternate },
    });
  });
});

import { describe, expect, it, vi } from "vitest";
import { seedProjectRole } from "./account-seeds";
import { runtimeFixture } from "./runtime-operations-fixture";
import { sleep } from "./strict-fixture";

/**
 * The export schedules (D3-10) behind real provider sessions on the mounted
 * controller: a signed-in human has its own schedules through its maintainer
 * role alone, the schedule runs without a session, and a call that waited
 * behind a held provider transaction is decided on the authority of its own
 * admission.
 */
const error = (category: string, reason: string) => ({ error: expect.objectContaining({ category, reason }) });
const masked = { status: 404, body: error("not_found", "resource_not_found") }, denied = { status: 403, body: error("forbidden", "permission_denied") };

async function fixture() {
  const f = await runtimeFixture({ exports: true });
  await f.startController();
  const [human, other] = await f.humans(2);
  const settings = { projectId: f.projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 };
  const schedules = async (client = human!) => (await client.run("user_backup.overview")).body.schedules as { scheduleId: string; version: number; suspended: string | null }[];
  return { f, human: human!, other: other!, settings, schedules };
}

describe("export schedules behind a provider session", () => {
  it("are the maintainer's own, run while the account is signed out and stop with its role", async () => {
    const { f, human, other, settings, schedules } = await fixture();
    expect(await human.run("user_backup.save", settings)).toMatchObject(masked);
    await f.grant(human.accountId, "operator");
    expect(await human.run("user_backup.save", settings)).toMatchObject(denied);
    for (const { accountId } of [human, other]) await f.grant(accountId, "maintainer");
    const created = await human.run("user_backup.save", settings, "create-1"), scheduleId = created.body.scheduleId as string;
    expect(created).toMatchObject({ status: 200, body: { projectId: f.projectId, version: 1 } });
    expect((await human.run("user_backup.save", settings, "create-1")).body).toEqual(created.body);

    expect((await human.call("/api/auth/sign-out", {})).status).toBe(200);
    expect((await human.run("user_backup.overview")).status).toBe(401);
    await f.runExports();
    expect((await human.login(human.address)).status).toBe(200);
    const { results } = (await human.run("user_backup.status")).body as { results: { executionId: string }[] };
    expect(results).toMatchObject([{ scheduleId, state: "succeeded", available: true }]);
    const { executionId } = results[0]!;
    expect(await human.run("user_backup.artifact", { executionId })).toMatchObject({ status: 200, body: { scheduleId, data: { project: { id: f.projectId } } } });

    // The other maintainer of the project learns nothing about it.
    expect(await schedules(other)).toEqual([]);
    expect(await other.run("user_backup.artifact", { executionId })).toMatchObject(masked);
    expect(await other.run("user_backup.save", { ...settings, scheduleId, expectedVersion: 1 })).toMatchObject(masked);

    await f.revoke(human.accountId, "maintainer");
    await f.runExports();
    expect(await human.run("user_backup.artifact", { executionId })).toMatchObject(denied);
    await f.grant(human.accountId, "maintainer");
    expect(await schedules()).toMatchObject([{ scheduleId, suspended: "permission_lost" }]);
    expect(((await human.run("user_backup.status")).body.results as object[])[0]).toMatchObject({ state: "denied", reason: "permission_lost" });
  }, 30_000);

  it.each(["user_backup.artifact", "user_backup.save"] as const)("decides a %s that waited behind the provider without the role it lost meanwhile", async operation => {
    const { f, human, settings } = await fixture();
    await f.grant(human.accountId, "maintainer");
    const scheduleId = (await human.run("user_backup.save", settings)).body.scheduleId as string;
    await f.runExports();
    const { executionId } = ((await human.run("user_backup.status")).body.results as { executionId: string }[])[0]!;
    const release = await f.holdProvider();
    let settled = false;
    // Queued first, so it is committed before the call is decided.
    const revoked = f.core(store => { seedProjectRole(store, human.accountId, f.projectId, "maintainer", false); });
    const pending = human.run(operation, operation === "user_backup.artifact" ? { executionId } : { ...settings, scheduleId, expectedVersion: 1, enabled: false }).finally(() => { settled = true; });
    // The revocation and the call behind it.
    await vi.waitFor(() => expect(f.admission().queuedCore).toBeGreaterThanOrEqual(2));
    await sleep(50);
    expect(settled).toBe(false);
    await release(); await revoked;
    expect(await pending).toMatchObject(masked);
    // The refused save left the first version in place.
    await f.grant(human.accountId, "maintainer");
    expect((await human.run("user_backup.overview")).body.schedules).toMatchObject([{ scheduleId, version: 1, enabled: true }]);
  });
});

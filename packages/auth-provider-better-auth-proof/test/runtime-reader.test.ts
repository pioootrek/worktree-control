import { describe, expect, it } from "vitest";
import type { ProviderSessionActor } from "@/server/modules/identity";
import { cliFixture } from "./cli-provider-fixture";
import { runtimeReaderFixture, EXISTING_HUMAN } from "./runtime-reader-fixture";
import { HUMAN_PASSWORD } from "./fixture";
import { legacyMemberships, RETIRED_ACCESS_ACTIONS, retiredAccessArgv } from "./legacy-memberships";
import { addRegistration } from "../../../tests/support/stored-state";

/*
 * The deferred human runtime memberships with real provider sessions. Since D3-1e no cookie route reads projects
 * through them: a browser reads projects with the shared project.list, project.status and project.worktrees
 * operations, proved in provider-project-reads.test.ts, and the retired `/api/runtime/read` is a closed denial here.
 * The scoped runtime reads and the human runtime mutations left with the joint claim and runtime cutover (D3-4/D3-5;
 * `claim.*` and `runtime.*` replace them). Configuration operations use
 * the shared registry since D3-6. No membership row read here decides anything a caller may do.
 */
type Fixture = Awaited<ReturnType<typeof runtimeReaderFixture>>;
async function login(f: Fixture) {
  await f.enroll(); const http = await f.listen();
  expect((await http.existing.login()).status).toBe(200);
  expect((await http.human.login(HUMAN_PASSWORD, "runtime-human@fixture.invalid")).status).toBe(200);
  return http;
}
describe("real shared provider human runtime reader", () => {
  it("keeps explicit legacy membership offline and on the controller without loading any provider, and refuses the retired access actions", async () => {
    const f = cliFixture();
    try {
      // Offline workflow owns its ordinary singleton store under the controller lock. No provider configuration exists. The human comes
      // from the account.create writer (the retired provider human writer is refused since D3-1a); the membership from the store's own
      // writer (the retired provider runtime-access writer is refused since D3-1b).
      const human = { id: await f.create() };
      const p = await f.offline(store => addRegistration(store, { name: "Offline", repositoryPath: "/code/offline", port: 3721, executable: "node", args: [] }));
      const input = { principalId: human.id, scope: { kind: "runtime-project", id: p.id }, role: "reader", permissions: ["projects:read"], expectedRevision: 0 };
      expect(await f.offline(store => legacyMemberships(store).runtime.set(input))).toMatchObject({ revision: 1 });
      const listed = await f.offline(store => legacyMemberships(store).runtime.list({ principalId: human.id, limit: 1 }));
      expect(listed).toMatchObject({ items: [{ revision: 1 }], nextAfter: null });
      for (const args of retiredAccessArgv(f.input, human.id, "k", p.id)) await expect(f.run(args), args.join(" ")).rejects.toMatchObject({ code: "invalid_input" });
      expect(await f.offline(store => legacyMemberships(store).runtime.list({ principalId: human.id, limit: 1 }))).toEqual(listed);
      expect(await f.offline(store => store.hasAuthenticationProviderData())).toBe(false);
    } finally { f.remove(); }
    const online = await runtimeReaderFixture();
    try {
      await online.set(EXISTING_HUMAN); expect(online.load).not.toHaveBeenCalled();
      expect(await online.legacy.runtime.list({ principalId: EXISTING_HUMAN })).toMatchObject({ items: [{ revision: 1 }], nextAfter: null });
      await expect(online.set(EXISTING_HUMAN)).rejects.toMatchObject({ code: "membership_revision_conflict" });
      // Strict input as the retired facade: a supplementary field, a foreign scope or a role outside the aggregate is invalid before any write.
      for (const extra of [{ actor: "local-admin" }, { sponsorId: EXISTING_HUMAN }, { scope: { kind: "knowledge-project", id: online.a.id } }, { role: "manager" }, { permissions: ["tests:run"] }]) {
        await expect(online.legacy.runtime.set({ principalId: EXISTING_HUMAN, scope: { kind: "runtime-project", id: online.a.id }, role: "reader", permissions: ["projects:read"], expectedRevision: 1, ...extra }))
          .rejects.toMatchObject({ code: "invalid_input" });
      }
      // The retired actions on the private socket (CLI) and the composition itself: invalid input, no admission, no write.
      const before = await online.legacy.runtime.list({ principalId: EXISTING_HUMAN });
      for (const args of retiredAccessArgv(online.input, EXISTING_HUMAN, online.a.id, online.a.id)) await expect(online.run(args), args.join(" ")).rejects.toMatchObject({ code: "invalid_input" });
      for (const action of RETIRED_ACCESS_ACTIONS) {
        await expect(online.composition.execute({ command: "auth-provider", action, input: { principalId: EXISTING_HUMAN, scope: { kind: "runtime-project", id: online.a.id }, expectedRevision: 1 } }), action)
          .rejects.toMatchObject({ code: "invalid_input" });
      }
      expect(await online.legacy.runtime.list({ principalId: EXISTING_HUMAN })).toEqual(before);
      expect(await online.revoke(EXISTING_HUMAN)).toMatchObject({ revision: 2, revokedAt: expect.any(String) });
      await expect(online.set(EXISTING_HUMAN, online.a.id, 1)).rejects.toMatchObject({ code: "membership_revision_conflict" });
      expect(await online.set(EXISTING_HUMAN, online.a.id, 2)).toMatchObject({ revision: 3, revokedAt: null });
      expect(online.load).not.toHaveBeenCalled();
    } finally { await online.close(); }
  });

  it("keeps an actor on the runtime that issued it, and answers every retired cookie route with one closed denial", async () => {
    const f = await runtimeReaderFixture(), other = await runtimeReaderFixture();
    try {
      const http = await login(f); await f.set(EXISTING_HUMAN); await f.set(f.human);
      const actor = await f.actor(http.human);
      // D3-3c retired the compact project accessor and the project target of the scoped legacy wait (project.wait replaces
      // them on the operation surfaces), and D3-4/D3-5 the scoped reads, claims and human runtime mutations with their
      // services (the claim.* and runtime.* operations replace them). D3-7 retired the scoped run wait and the human test
      // facade with their captured authority (the test_run.* operations replace them, runtime-verification.test.ts).
      for (const name of ["scopedCompactProjectStatus", "waitForScopedStatusChange", "scopedProjects", "scopedProjectStatus", "scopedWorktrees",
        "claimScopedProject", "mutateHumanRuntime", "operate", "operateClaimedRuntime", "reserve", "claimProject", "runtimeMetrics",
        "humanConfigurationOperation", "scopedProjectConfiguration", "setScopedTestPresetTimeout",
        "waitForScopedTestChange", "humanVerificationOperation"]) {
        expect(name in f.service, name).toBe(false);
      }
      // A copy and another lifetime's runtime each refuse the actor as not current; the issuing runtime still holds it.
      const holds = (x: Fixture, value: ProviderSessionActor) => x.core(() => x.runtime().isCurrentProviderSession(value, new Date().toISOString()));
      expect(await holds(f, actor)).toBe(true);
      expect(await holds(f, { ...actor } as ProviderSessionActor)).toBe(false);
      await login(other); await other.set(EXISTING_HUMAN);
      // Both loaded runtimes contain this same stable account ID. Object ownership still differs.
      const existing = await f.actor(http.existing);
      for (const foreign of [actor, existing]) expect(await holds(other, foreign)).toBe(false);
      for (const path of ["/api/projects", "/api/dashboard", "/api/capacity", "/api/logs", "/api/auth/provider", "/api/runtime/claim", "/api/runtime/read", "/api/runtime/read/unknown", "/api/runtime/tests", "/api/test-runs"]) {
        expect((await http.human.call(path, { body: {}, headers: { authorization: `Bearer ${f.installationToken}` } })).status, path).toBe(401);
      }
      // The retired cookie read route: the same closed denial with a valid session alone, for every former operation.
      for (const body of [{ operation: "list-projects" }, { operation: "project-status", projectId: f.a.id }, { operation: "list-worktrees", projectId: f.a.id }]) {
        expect(await http.human.call("/api/runtime/read", { body }), body.operation).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      }
      // The retired cookie claim and runtime route (D3-4/D3-5; claim.* and runtime.* on /api/operations replace it): the same
      // closed denial for every former operation, and the foreign claim is untouched.
      for (const operation of ["claim", "renew", "release", "start", "restart", "stop", "switch"]) {
        expect(await http.human.call("/api/runtime/mutate", { body: { operation, projectId: f.a.id, worktreePath: "/code/a", idempotencyKey: operation } }), operation)
          .toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      }
      expect(await f.core(() => f.store.claimSlots().readSlot(f.a.id, Date.now())?.claim?.claimId)).toBe(f.foreignClaim.claimId);
      expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    } finally { await f.close(); await other.close(); }
  });
});

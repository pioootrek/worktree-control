import { describe, expect, it, vi } from "vitest";
import { IdentityService, type ProviderSessionActor } from "@/server/modules/identity";
import { cliFixture } from "./cli-provider-fixture";
import { runtimeReaderFixture, EXISTING_HUMAN, SECRET } from "./runtime-reader-fixture";
import { HUMAN_PASSWORD, readCommitted } from "./fixture";
import { gate } from "./strict-fixture";
import { legacyMemberships, RETIRED_ACCESS_ACTIONS, retiredAccessArgv } from "./legacy-memberships";

/*
 * The deferred human runtime memberships with real provider sessions. Since D3-1e no cookie route reads projects
 * through them: a browser reads projects with the shared project.list, project.status and project.worktrees
 * operations, proved in provider-project-reads.test.ts, and the retired `/api/runtime/read` is a closed denial here.
 * The scoped runtime reads and the human runtime mutations left with the joint claim and runtime cutover (D3-4/D3-5;
 * `claim.*` and `runtime.*` replace them). What stays is the domain authorization the deferred verification and
 * configuration APIs still rely on, called directly inside the store owner's admission: membership filtering, safe
 * fields, copied actors, and the recheck after Git discovery, here through the human configuration read.
 */
type Fixture = Awaited<ReturnType<typeof runtimeReaderFixture>>;
async function login(f: Fixture) {
  await f.enroll(); const http = await f.listen();
  expect((await http.existing.login()).status).toBe(200);
  expect((await http.human.login(HUMAN_PASSWORD, "runtime-human@fixture.invalid")).status).toBe(200);
  return http;
}
/** The fields of a value as JSON carries them. */
const fields = (value: unknown) => Object.keys(JSON.parse(JSON.stringify(value)) as object).sort();
const REFUSED = /invalid_credential|runtime_forbidden|project_access_denied/;
/** A runtime membership on A with config:write through the store's own writer, so the human configuration read admits it. */
const configurationMember = (f: Fixture, principalId: string) =>
  f.legacy.runtime.set({ principalId, scope: { kind: "runtime-project", id: f.a.id }, role: "operator", permissions: ["projects:read", "config:write"], expectedRevision: 0 });
describe("real shared provider human runtime reader", () => {
  it("keeps explicit legacy membership offline and on the controller without loading any provider, and refuses the retired access actions", async () => {
    const f = cliFixture();
    try {
      // Offline workflow owns its ordinary singleton store under the controller lock. No provider configuration exists. The human comes
      // from the account.create writer (the retired provider human writer is refused since D3-1a); the membership from the store's own
      // writer (the retired provider runtime-access writer is refused since D3-1b).
      const human = { id: await f.create() };
      const p = await f.offline(store => store.addProject({ name: "Offline", repositoryPath: "/code/offline", port: 3721, executable: "node", args: [] }));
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

  it("filters two real provider actors through the scoped reads, preserves the existing human/history, and exposes only safe fields with no own lease", async () => {
    const f = await runtimeReaderFixture();
    try {
      const before = await f.core(() => ({ principal: f.store.getPrincipal(EXISTING_HUMAN), grants: f.store.listKnowledgeProjectGrants(EXISTING_HUMAN), credentials: f.store.listPrincipalCredentials(EXISTING_HUMAN) }));
      const history = readCommitted(f.paths.databasePath, db => db.prepare("SELECT * FROM knowledge_history").all());
      expect(history).toMatchObject([{ record_kind: "project", record_id: f.a.id }]);
      const http = await login(f), existing = await f.actor(http.existing), human = await f.actor(http.human);
      // The runtime scope the deferred APIs authorize against: the actor's current memberships, as the identity resolves them.
      const projects = (actor: ProviderSessionActor) => f.core(() => f.composition.identity.runtimeAccessFor(actor).map(({ projectId, actions }) => ({ id: projectId, actions })));
      for (const actor of [existing, human]) expect(await projects(actor)).toEqual([]);
      // A Knowledge membership is no runtime membership.
      await f.legacy.knowledge.set({ principalId: f.human, scope: { kind: "knowledge-project", id: f.a.id }, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 });
      expect(await projects(human)).toEqual([]);
      await f.set(EXISTING_HUMAN); await f.set(f.human, f.b.id);
      expect(await projects(existing)).toMatchObject([{ id: f.a.id, actions: ["projects:read"] }]);
      expect(await projects(human)).toMatchObject([{ id: f.b.id }]);
      expect(await projects(human)).toHaveLength(1);
      // A project without a membership and a missing one are the same refusal.
      const refusal = (projectId: string) => f.core(() => f.composition.identity.authorizeRuntime(human, projectId, "projects:read")).then(() => null, (error: Error & { code?: string }) => ({ name: error.name, code: error.code, message: error.message }));
      const hidden = await refusal(f.a.id);
      expect(hidden).toMatchObject({ code: "runtime_forbidden" }); expect(await refusal("unknown")).toEqual(hidden);
      await f.set(f.human);
      expect(await refusal(f.a.id)).toBeNull();
      const scope = await projects(human);
      expect(scope).toEqual(expect.arrayContaining([{ id: f.a.id, actions: ["projects:read"] }]));
      for (const entry of scope) expect(fields(entry)).toEqual(["actions", "id"]);
      const described = await f.core(() => f.composition.identity.describeIdentity(human));
      // Neither the authority nor the identity names the environment, or the live session claim on A, its holder or its reason.
      for (const secret of [SECRET, f.foreignClaim.claimId, f.foreignClaim.holder.id]) expect(JSON.stringify([scope, described])).not.toContain(secret);
      expect(await f.core(() => f.composition.identity.describeIdentity(existing))).toMatchObject({ credential: null, runtimeAccess: [{ projectId: f.a.id, actions: ["projects:read"] }] });
      expect(await f.core(() => ({ principal: f.store.getPrincipal(EXISTING_HUMAN), grants: f.store.listKnowledgeProjectGrants(EXISTING_HUMAN), credentials: f.store.listPrincipalCredentials(EXISTING_HUMAN) }))).toEqual(before);
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT * FROM knowledge_history").all())).toEqual(history);
      expect(await f.core(() => f.store.listPrincipals("owner"))).toEqual([]);
      expect(await f.core(() => f.store.listPrincipals("human"))).toContainEqual(before.principal);
      expect(f.load).toHaveBeenCalledOnce();
      // The holder agent's credential keeps its delegated scope; its live session claim is no part of that authority.
      const agentScope = await f.core(() => f.composition.identity.runtimeAccessFor(f.agentActor));
      // Neither the seeded credential nor its delegation expires.
      expect(agentScope).toEqual([{ projectId: f.a.id, actions: ["projects:read", "claims:manage", "tests:run"], expiresAt: null }]);
      expect(JSON.stringify(agentScope)).not.toContain(f.foreignClaim.claimId);
    } finally { await f.close(); }
  });

  it("never lets a reader mutate or use copied, foreign, missing-authority or bearer-owner actors; the retired cookie read route is closed", async () => {
    const f = await runtimeReaderFixture(), other = await runtimeReaderFixture();
    try {
      const http = await login(f); await f.set(EXISTING_HUMAN); await f.set(f.human);
      const actor = await f.actor(http.human);
      for (const action of ["claims:manage", "runtime:control", "profiles:select", "config:write", "tests:run"] as const) {
        await expect(f.core(() => f.composition.identity.authorizeRuntime(actor, f.a.id, action))).rejects.toMatchObject({ code: "runtime_forbidden" });
      }
      // D3-3c retired the compact project accessor and the project target of the scoped legacy wait (project.wait replaces
      // them on the operation surfaces), and D3-4/D3-5 the scoped reads, claims and human runtime mutations with their
      // services (the claim.* and runtime.* operations replace them). A spoofed agent owner still gains nothing: the
      // remaining run-only wait refuses the provider actor before any waiter, and a project target is invalid before any read.
      for (const name of ["scopedCompactProjectStatus", "waitForScopedStatusChange", "scopedProjects", "scopedProjectStatus", "scopedWorktrees",
        "claimScopedProject", "mutateHumanRuntime", "operate", "operateClaimedRuntime", "reserve", "claimProject", "runtimeMetrics"]) {
        expect(name in f.service, name).toBe(false);
      }
      const spoof = { owner: "agent:mcp:spoof" };
      await expect(f.core(() => f.service.waitForScopedTestChange(actor, spoof, { runId: "00000000-0000-4000-8000-00000000dead", cursor: "spoof", timeoutMs: 50 })))
        .rejects.toMatchObject({ code: "project_access_denied" });
      await expect(f.core(() => f.service.waitForScopedTestChange(actor, spoof, { projectId: f.a.id, cursor: "spoof", timeoutMs: 50 })))
        .rejects.toMatchObject({ code: "invalid_request" });
      expect(f.service.statusWaitDiagnostics()).toMatchObject({ waiters: 0, waiterTimers: 0 });
      await expect(f.core(() => f.composition.identity.requireOwnerSession(actor))).rejects.toMatchObject({ code: "owner_authentication_required" });
      // Positive control: the live actor itself is current and keeps its read scope, and only that.
      expect(await f.core(() => f.composition.identity.runtimeAccessFor(actor))).toMatchObject([{ projectId: f.a.id }]);
      await expect(f.core(() => f.composition.identity.authorizeRuntime(actor, f.b.id, "projects:read"))).rejects.toMatchObject({ code: "runtime_forbidden" });
      // A copy, another lifetime's identity and an identity without the provider authority each refuse the actor as not current,
      // the check every scoped read makes first.
      const copied = { ...actor } as ProviderSessionActor;
      await expect(f.core(() => f.composition.identity.describeIdentity(copied))).rejects.toMatchObject({ code: "invalid_credential" });
      await expect(f.core(() => f.composition.identity.runtimeAccessFor(copied))).rejects.toMatchObject({ code: "invalid_credential" });
      await expect(other.core(() => other.composition.identity.describeIdentity(actor))).rejects.toMatchObject({ code: "invalid_credential" });
      await login(other); await other.set(EXISTING_HUMAN);
      // Both loaded runtimes contain this same stable owner ID. Object ownership still differs.
      const existing = await f.actor(http.existing);
      await expect(other.core(() => other.composition.identity.describeIdentity(existing))).rejects.toMatchObject({ code: "invalid_credential" });
      await expect(other.core(() => other.composition.identity.runtimeAccessFor(existing))).rejects.toMatchObject({ code: "invalid_credential" });
      const identityWithoutAuthority = new IdentityService(f.store, undefined, undefined, undefined, undefined, f.store, undefined, f.store.runtimeMemberships());
      await expect(f.core(() => identityWithoutAuthority.describeIdentity(actor))).rejects.toMatchObject({ code: "invalid_credential" });
      await expect(f.core(() => f.composition.identity.authorizeRuntime(f.legacyBearer, f.a.id, "projects:read"))).rejects.toMatchObject({ code: "runtime_forbidden" });
      for (const path of ["/api/projects", "/api/dashboard", "/api/capacity", "/api/logs", "/api/auth/provider", "/api/runtime/claim", "/api/runtime/read", "/api/runtime/read/unknown"]) {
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

  it.each(["revoke", "disable", "logout", "recovery", "factor-reset", "expiry", "role", "permissions", "membership-delete", "subject-revoke", "existing-disable", "permissions-malformed"] as const)("refuses the human configuration read's retained result after %s during Git discovery", async reason => {
    const f = await runtimeReaderFixture({ configuration: true }), entered = gate(), resume = gate();
    let pending: Promise<unknown> | undefined;
    try {
      // The scoped worktree read left with D3-4/D3-5; the human configuration read discovers the worktree the same way.
      await f.core(() => f.releaseForeignClaim());
      const http = await login(f), ownerRead = reason === "recovery" || reason === "existing-disable";
      const principalId = ownerRead ? EXISTING_HUMAN : f.human, client = ownerRead ? http.existing : http.human;
      await configurationMember(f, principalId); const actor = await f.actor(client);
      const read = () => f.service.humanConfigurationOperation(actor, { operation: "configuration", projectId: f.a.id, worktreePath: f.a.repositoryPath });
      // Positive control before the hold.
      expect(await read()).toMatchObject({ projectId: f.a.id });
      f.hooks.git = async () => { entered.open(); await resume.opened; };
      pending = read();
      const outcome = pending.then(value => ({ value }), (error: unknown) => error);
      await entered.opened;
      expect(f.store.admissionSnapshot().coreActive).toBe(0);
      if (reason === "revoke") await f.revoke(f.human);
      if (reason === "disable") await f.disable(f.human);
      if (reason === "logout") expect((await http.human.call("/api/auth/sign-out", { body: {} })).status).toBe(200);
      if (reason === "recovery") await f.recover(EXISTING_HUMAN, "replacement-human-password-1");
      if (reason === "factor-reset") await f.recover(f.human, "replacement-human-reset-password-1", "reset");
      if (reason === "existing-disable") await f.sql("UPDATE remote_principals SET status='revoked' WHERE id=?", [EXISTING_HUMAN]);
      if (reason === "expiry") await f.sql('UPDATE authentication_ba_session SET "expiresAt"=?', [new Date(Date.now() - 60_000).toISOString()]);
      if (reason === "membership-delete") await f.sql("DELETE FROM runtime_human_memberships WHERE principal_id=?", [f.human]);
      if (reason === "subject-revoke") await f.sql("UPDATE authentication_provider_subjects SET status='revoked',revoked_at=? WHERE principal_id=?", [new Date().toISOString(), f.human]);
      if (reason === "role" || reason === "permissions" || reason === "permissions-malformed") {
        // Simulate corrupted current rows; policy must still refuse a retained actor.
        await f.sql("PRAGMA ignore_check_constraints=ON");
        try { await f.sql(reason === "role" ? "UPDATE runtime_human_memberships SET role='manager'" : reason === "permissions-malformed" ? "UPDATE runtime_human_memberships SET permissions_json='null'" : `UPDATE runtime_human_memberships SET permissions_json='["tests:run"]'`); }
        finally { await f.sql("PRAGMA ignore_check_constraints=OFF"); }
      }
      resume.open();
      expect(await outcome).toMatchObject({ code: expect.stringMatching(REFUSED) });
      f.hooks.git = undefined;
      await expect(f.service.humanConfigurationOperation(actor, { operation: "configuration", projectId: f.a.id, worktreePath: f.a.repositoryPath })).rejects.toMatchObject({ code: expect.stringMatching(REFUSED) });
    } finally { resume.open(); await pending?.catch(() => {}); await f.close(); }
  });

  it("rechecks after a real provider borrow and a queued revoke ahead of Git readmission", async () => {
    const f = await runtimeReaderFixture({ configuration: true }), entered = gate(), resume = gate(), borrowed = gate(), release = gate();
    let pending: Promise<unknown> | undefined, borrow: Promise<unknown> | undefined, revoke: Promise<unknown> | undefined;
    try {
      await f.core(() => f.releaseForeignClaim());
      const http = await login(f); await configurationMember(f, f.human); const actor = await f.actor(http.human);
      f.hooks.git = async () => { entered.open(); await resume.opened; };
      pending = f.service.humanConfigurationOperation(actor, { operation: "configuration", projectId: f.a.id, worktreePath: f.a.repositoryPath });
      const outcome = pending.catch(error => error); await entered.opened;
      borrow = f.store.authenticationProviderStorage().borrow(async () => { borrowed.open(); await release.opened; });
      await borrowed.opened;
      // The deferred membership's revoke queues one core phase behind the held borrow, as the retired action did.
      revoke = f.legacy.runtime.revoke({ principalId: f.human, scope: { kind: "runtime-project", id: f.a.id }, expectedRevision: 1 });
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
      resume.open(); await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(2));
      release.open(); await borrow; await revoke;
      expect(await outcome).toMatchObject({ code: expect.stringMatching(REFUSED) });
    } finally { resume.open(); release.open(); await Promise.allSettled([pending, borrow, revoke]); await f.close(); }
  });
});

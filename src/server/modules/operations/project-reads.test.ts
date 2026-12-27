// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProcessManager } from "@/server/process-manager";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { COORDINATION_FIRST_USE_MS } from "@/server/infrastructure/sqlite/coordination-session-queries";
import { AccountGrantsQueries } from "@/server/infrastructure/sqlite/account-grants-queries";
import { ProjectCatalogQueries, ProjectDirectoryQueries } from "@/server/infrastructure/sqlite/project-directory-queries";
import { initializeSchema } from "@/server/infrastructure/sqlite/migrations";
import { inspectSchema } from "@/server/infrastructure/sqlite/schema-inspection";
import { SUPPORTED_SCHEMA_VERSION } from "@/server/infrastructure/sqlite/migration-registry";
import { schemaAt49 } from "@/server/infrastructure/sqlite/fixtures/released-schema";
import { GitCommandCapacityError } from "@/server/git-worktrees";
import { CoalescingWorktreeDiscovery, WORKTREE_DISCOVERY_LIMITS, type WorktreeGit } from "./adapters/worktree-discovery";
import { sqliteGrants } from "./adapters/sqlite-grants";
import { SqliteResourceResolver } from "./adapters/sqlite-resolver";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { OperationRegistry, type Operation } from "./operation";
import type { ProjectListResult, ProjectStatusResult } from "@/shared/contracts/operations";
import { A, createWorld, credentialSession, localOperatorSession, presented } from "./operations-fixture";
import { createProjectReads, type ProjectReadPorts, MAX_PROJECT_REGISTRATIONS, MAX_PROJECT_WORKTREES, PROJECT_WORKTREES_TIMEOUT_MS } from "./project-reads";
import type { ReleaseContext } from "./release";
import { OperationRunner, type RunResult } from "./runner";
import { addRegistration, humanAccounts } from "../../../../tests/support/stored-state";

/**
 * D2a: the three project reads through the real runner, over a real store,
 * the SQLite grants and resolver adapters and the coalescing discovery. Only
 * credentials are fixtures; projects, registrations, claims and grants are
 * SQLite rows written through the store's own paths.
 */
const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const CLAIM_ID = "c0000000-0000-4000-8000-000000000001";
const HOLDER = credentialSession("d0000000-0000-4000-8000-000000000001", "provider_session", "provider-holder");
const AT = "2026-11-16T00:00:00.000Z";
let ports = 7100;

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function reparent(database: Database.Database, registration: string, parent: string | null): void {
  database.transaction(() => {
    database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    database.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, registration);
  })();
}

function fixture(processes?: ProcessManager, workers?: ProjectReadPorts["workers"]) {
  const root = mkdtempSync(join(tmpdir(), "project-reads-")); roots.push(root);
  const store = new SqliteStateStore(join(root, "state.sqlite"));
  closers.push(() => store.close());
  const database = ownedFixtureDatabase(store);
  const world = createWorld();
  const tree = (path: string, branch: string) => ({ path, branch, head: "a".repeat(40), shortHead: "aaaaaaaa", detached: false, locked: false, prunable: false, dirty: true,
    // A field outside the allowlist: it must never be released.
    statusError: "private Git error text" });
  const gates = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
  const git = {
    listTrees: vi.fn((path: string): Promise<unknown[]> => {
      const gate = gates.get(path);
      if (gate) return gate.promise;
      if (path.endsWith("broken")) return Promise.reject(new Error("fatal: private path /secret"));
      return Promise.resolve([tree(path, "main"), tree(`${path}-feature`, "feature")]);
    }),
    worktreeDirty: vi.fn(async (_path: string) => true),
    branchFacts: vi.fn(async (_path: string): Promise<ReadonlyMap<string, unknown>> => new Map([
      ["main", { lastCommitAt: AT, merged: false, mergedInto: "main", isDefaultBranch: true }],
      ["feature", { lastCommitAt: AT, merged: true, mergedInto: "main", isDefaultBranch: false }],
    ])),
  };
  const discovery = new CoalescingWorktreeDiscovery(git);
  const placement = processes ?? { statusSummary: vi.fn((id: string) => id === ids.alpha
    ? { phase: "running", worktreePath: "/code/alpha-feature", startedAt: AT } : { phase: "stopped", worktreePath: null, startedAt: null }) };
  const catalog = store.projectCatalogReader();
  const observations = vi.spyOn(catalog, "registrations");
  const reads = createProjectReads({ catalog, placement, discovery, ...(workers ? { workers } : {}) });
  const registry = new OperationRegistry();
  const list = registry.register(reads.list), status = registry.register(reads.status), worktrees = registry.register(reads.worktrees);
  const runner = new OperationRunner({ ...world.runtime(), grants: sqliteGrants(new AccountGrantsQueries(database)),
    resolver: new SqliteResourceResolver(new ProjectDirectoryQueries(database)) });

  const project = (id: string, status: "active" | "archived" = "active") =>
    store.saveKnowledgeProject({ id, name: `Name ${id}`, status, revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
  const register = (name: string, parent: string | null, repositoryPath = `/code/${name}`) => {
    const id = addRegistration(store, { name, repositoryPath, port: ports++, executable: "node", args: ["--secret-flag", name] }).id;
    reparent(database, id, parent);
    return id;
  };
  for (const id of ["project-a", "project-b", "project-empty"]) project(id);
  project("project-archived", "archived");
  const ids = {
    alpha: register("alpha", "project-a"), alpha2: register("alpha2", "project-a"), beta: register("beta", "project-b"),
    archived: register("old", "project-archived"), parentless: register("loose", null), broken: register("broken", "project-b", "/code/broken"),
  };
  const sessions = store.coordinationSessions(), now = world.clock.now;
  sessions.create({
    ...sessions.policy(), id: HOLDER.id, generation: 1, verifier: "b".repeat(64), mode: "better-auth",
    listener: "api", actorKind: "human", accountId: "holder", path: "provider_session", credentialId: "provider-holder", credentialGeneration: 1,
    createdAt: now, firstUsedAt: null, lastActivityAt: null, expiresAt: now + COORDINATION_FIRST_USE_MS, closedAt: null, retainUntil: null,
  }, now);
  const acquire = (registrationId: string, claimId: string, holder: typeof HOLDER, worktreePath: string) => {
    const result = store.claimSlots().acquire({ registrationId, claimId, holder, worktreePath, now: world.clock.now, ttlMs: 60_000, reason: "private holder reason" });
    if (result.outcome !== "acquired") throw new Error(result.outcome);
    return result.claim;
  };
  acquire(ids.alpha, CLAIM_ID, HOLDER, "/code/alpha");

  const grant = (account: string, role: string, projectId: string | null) => database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)")
    .run(account, role, projectId === null ? "installation" : "project", projectId, AT);
  const revoke = (account: string) => database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  const agent = (name: string, role?: string, projectId: string | null = "project-a") => {
    store.savePrincipal({ id: name, kind: "agent", status: "active" }, "fixture");
    if (role) grant(name, role, projectId);
    return world.agent(name).context;
  };
  const human = (name: string, role?: string, projectId: string | null = "project-a") => {
    humanAccounts(store).createHumanPrincipal({ id: name, kind: "human", status: "active" }, "fixture");
    if (role) grant(name, role, projectId);
    return world.human(name).context;
  };
  return { store, database, world, acquire, observations, git, gates, tree, discovery, placement, registry, runner, list, status, worktrees, ids, agent, human, grant, revoke, reparent: (id: string, to: string | null) => reparent(database, id, to) };
}
type Fixture = ReturnType<typeof fixture>;
const notFound = { ok: false, error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: null } };

describe("project reads (D2a)", () => {
  it("gives a zero-role account an empty list and the missing-resource answer for every project, existing or not", async () => {
    const f = fixture(), zero = f.agent("zero");
    expect(await f.runner.run(f.list, zero, {})).toEqual({ ok: true, replayed: false, value: { items: [], nextCursor: null } });
    for (const projectId of ["project-a", "project-archived", "does-not-exist"]) {
      expect(await f.runner.run(f.status, zero, { projectId })).toEqual(notFound);
      expect(await f.runner.run(f.worktrees, zero, { projectId })).toEqual(notFound);
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it("reads runtime summaries only for registrations on the visible page", async () => {
    const processes = new ProcessManager();
    const summaries = vi.spyOn(processes, "statusSummary");
    const snapshots = vi.spyOn(processes, "snapshot");
    const f = fixture(processes);
    expect(await f.runner.run(f.list, f.agent("zero"), {})).toMatchObject({ ok: true, value: { items: [] } });
    expect(summaries).not.toHaveBeenCalled();

    const reader = f.agent("reader", "reader", "project-a");
    f.grant("reader", "reader", "project-b");
    expect(await f.runner.run(f.list, reader, { limit: 1 })).toMatchObject({
      ok: true, value: { items: [{ projectId: "project-a" }], nextCursor: expect.any(String) },
    });
    expect(summaries.mock.calls.map(([id]) => id)).toEqual([f.ids.alpha, f.ids.alpha2].sort());
    expect(snapshots).not.toHaveBeenCalled();
  });

  it("reports the selected worktree for a stopped or failed runtime, never the path it last ran", async () => {
    const f = fixture(), installation = f.world.installation("api").context;
    f.store.setSelectedWorktree(f.ids.alpha2, "/code/alpha2-selected");
    const summaries = f.placement.statusSummary as unknown as ReturnType<typeof vi.fn>;
    for (const phase of ["stopped", "failed"] as const) {
      // An explicit start on a non-selected worktree, then a stop: the runtime keeps its last path.
      summaries.mockImplementation((id: string) => id === f.ids.alpha2
        ? { phase, worktreePath: "/code/alpha2-explicit", startedAt: null } : { phase: "stopped", worktreePath: null, startedAt: null });
      const listed = await f.runner.run(f.list, installation, {});
      if (!listed.ok) throw new Error(listed.error.reason);
      const entry = listed.value.items.flatMap(item => item.registrations).find(registration => registration.registrationId === f.ids.alpha2);
      expect([phase, entry?.worktreePath]).toEqual([phase, "/code/alpha2-selected"]);
      const compact = await f.runner.run(f.status, installation, { projectId: "project-a", compact: true });
      if (!compact.ok) throw new Error(compact.error.reason);
      expect(compact.value.registrations.find(registration => registration.registrationId === f.ids.alpha2)?.worktreePath).toBe("/code/alpha2-selected");
    }
    // A live runtime, or a failed one that still owns its process group (a failed stop), reports the worktree it holds.
    const reported = async () => {
      const listed = await f.runner.run(f.list, installation, {});
      if (!listed.ok) throw new Error(listed.error.reason);
      const compact = await f.runner.run(f.status, installation, { projectId: "project-a", compact: true });
      if (!compact.ok) throw new Error(compact.error.reason);
      const full = await f.runner.run(f.status, installation, { projectId: "project-a" });
      if (!full.ok) throw new Error(full.error.reason);
      return [listed.value.items.flatMap(item => item.registrations), compact.value.registrations, full.value.registrations]
        .map(entries => entries.find(registration => registration.registrationId === f.ids.alpha2)?.worktreePath);
    };
    for (const held of [{ phase: "running", ownsProcess: true }, { phase: "failed", ownsProcess: true }]) {
      summaries.mockImplementation((id: string) => id === f.ids.alpha2
        ? { ...held, worktreePath: "/code/alpha2-explicit", startedAt: AT } : { phase: "stopped", worktreePath: null, startedAt: null });
      expect([held, await reported()]).toEqual([held, ["/code/alpha2-explicit", "/code/alpha2-explicit", "/code/alpha2-explicit"]]);
    }
    // A failed runtime that owns nothing any more reports the selected worktree on every form.
    summaries.mockImplementation((id: string) => id === f.ids.alpha2
      ? { phase: "failed", ownsProcess: false, worktreePath: "/code/alpha2-explicit", startedAt: AT } : { phase: "stopped", worktreePath: null, startedAt: null });
    expect(await reported()).toEqual(["/code/alpha2-selected", "/code/alpha2-selected", "/code/alpha2-selected"]);
    // A malformed ownership flag is refused, never read as ownership.
    summaries.mockImplementation((id: string) => id === f.ids.alpha2
      ? { phase: "failed", ownsProcess: "yes", worktreePath: "/code/alpha2-explicit", startedAt: AT } : { phase: "stopped", worktreePath: null, startedAt: null });
    expect(await f.runner.run(f.list, installation, {})).toMatchObject({ ok: false, error: { category: "internal" } });
  });

  it("filters before pagination: a reader sees only its project, with no cursor betraying hidden ones", async () => {
    const f = fixture(), reader = f.agent("reader", "reader");
    const listed = await f.runner.run(f.list, reader, { limit: 1 });
    expect(listed).toEqual({ ok: true, replayed: false, value: { nextCursor: null, items: [{
      projectId: "project-a", name: "Name project-a", status: "active", registrationsTruncated: false,
      registrations: [
        { registrationId: f.ids.alpha, name: "alpha", port: expect.any(Number), phase: "running", worktreePath: "/code/alpha-feature", claim: "other", claimWorktreePath: "/code/alpha", mappingVersion: expect.any(Number) },
        { registrationId: f.ids.alpha2, name: "alpha2", port: expect.any(Number), phase: "stopped", worktreePath: null, claim: "none", mappingVersion: expect.any(Number) },
      ].sort((l, r) => (l.registrationId < r.registrationId ? -1 : 1)),
    }] } });
    // A hidden project answers exactly like a missing one.
    expect(await f.runner.run(f.status, reader, { projectId: "project-b" })).toEqual(await f.runner.run(f.status, reader, { projectId: "nope" }));
  });

  it("pages an admin through every project, never through a parentless registration", async () => {
    const f = fixture(), admin = f.human("admin", "admin", null);
    const seen: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page: RunResult<ProjectListResult> = await f.runner.run(f.list, admin, { limit: 2, ...(cursor ? { cursor } : {}) });
      if (!page.ok) throw new Error(page.error.reason);
      seen.push(...page.value.items.map(item => item.projectId));
      cursor = page.value.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["project-a", "project-archived", "project-b", "project-empty"]);
  });

  it("lists archived, empty and parentless entries to full authority on every full-authority listener", async () => {
    const f = fixture();
    for (const context of [f.world.installation("api").context, f.world.installation("mcp").context, f.world.operator()]) {
      const listed = await f.runner.run(f.list, context, {});
      if (!listed.ok) throw new Error(listed.error.reason);
      const items = listed.value.items;
      expect(items.map(item => [item.projectId, item.status, item.registrations.map(r => r.registrationId)])).toEqual([
        ["project-a", "active", [f.ids.alpha, f.ids.alpha2].sort()],
        ["project-archived", "archived", [f.ids.archived]],
        ["project-b", "active", [f.ids.beta, f.ids.broken].sort()],
        ["project-empty", "active", []],
        [null, null, [f.ids.parentless]],
      ]);
      expect(items[4].name).toBe("loose");
    }
  });

  it("projects status by permission: launch only with config:read, the holder only with claims:manage, writable with knowledge:write", async () => {
    const f = fixture();
    const reader = await f.runner.run(f.status, f.agent("reader", "reader"), { projectId: "project-a" });
    const maintainer = await f.runner.run(f.status, f.human("maint", "maintainer"), { projectId: "project-a" });
    const operator = await f.runner.run(f.status, f.agent("op", "operator"), { projectId: "project-a" });
    if (!reader.ok || !maintainer.ok || !operator.ok) throw new Error("expected success");
    const alpha = (value: typeof reader.value) => value.registrations.find(r => r.registrationId === f.ids.alpha) as unknown as Record<string, unknown>;
    // Reader holds config:read but not claims:manage or knowledge:write.
    expect(reader.value).toMatchObject({ projectId: "project-a", status: "active", revision: 1, writable: false, compact: false });
    expect(alpha(reader.value).launch).toEqual({ executable: "node", args: ["--secret-flag", "alpha"] });
    expect(alpha(reader.value)).not.toHaveProperty("claimHolder");
    expect(alpha(reader.value)).not.toHaveProperty("forceReleaseClaimId");
    expect(alpha(operator.value)).not.toHaveProperty("forceReleaseClaimId");
    expect(operator.value.writable).toBe(true);
    // Holder identity only: never the claim's reason, owner string or times.
    expect(alpha(operator.value).claimHolder).toEqual({ kind: "human", accountId: "holder" });
    expect(JSON.stringify(operator.value)).not.toMatch(/private holder reason|expiresAt|createdAt/);
    expect(alpha(maintainer.value)).toMatchObject({ claim: "other", forceReleaseClaimId: CLAIM_ID, selectedWorktreePath: null, startedAt: AT, managedServer: true, phase: "running" });
    // The serialized DTO carries no owner string, token hash or credential.
    expect(JSON.stringify(maintainer.value)).not.toMatch(/local-user|token_hash|credential/);
  });

  it("withholds launch and holder from a status holder without config:read, and compact releases summaries only", async () => {
    const f = fixture();
    const secrets = f.agent("secrets-only", "secrets");
    // Visible through `secrets`, but without project:read: forbidden, not hidden.
    expect(await f.runner.run(f.status, secrets, { projectId: "project-a" })).toMatchObject({ ok: false, error: { category: "forbidden", reason: "permission_denied" } });
    expect(await f.runner.run(f.list, secrets, {})).toMatchObject({ ok: true, value: { items: [] } });
    const compact = await f.runner.run(f.status, f.human("maint", "maintainer"), { projectId: "project-a", compact: true });
    if (!compact.ok) throw new Error(compact.error.reason);
    expect(compact.value.compact).toBe(true);
    for (const entry of compact.value.registrations) expect(Object.keys(entry).sort()).toEqual(["claim", ...(entry.claim === "none" ? [] : ["claimWorktreePath"]), "mappingVersion", "name", "phase", "port", "registrationId", "worktreePath"]);
  });

  it("recovers an instance only in the owning tab and only with claims:manage", async () => {
    const f = fixture();
    f.human("holder", "operator");
    const detail = async (session: typeof HOLDER | null) => {
      f.world.verifier.register("cookie-holder", "provider_session", "provider-holder", { kind: "human", accountId: A("holder") }, { session });
      const caller = f.world.boundary("better-auth", "api").mint(presented({ providerSession: { secret: "cookie-holder" }, browserHeaders: true }));
      const status = await f.runner.run(f.status, caller, { projectId: "project-a" });
      const list = await f.runner.run(f.list, caller, {});
      if (!status.ok || !list.ok) throw new Error("expected visible project");
      const entry = status.value.registrations.find(row => row.registrationId === f.ids.alpha)!;
      const summary = list.value.items[0].registrations.find(row => row.registrationId === f.ids.alpha)!;
      expect(summary.claim).toBe(entry.claim);
      expect(summary.claimWorktreePath).toBe("/code/alpha");
      expect(summary).not.toHaveProperty("ownClaim");
      expect(summary).not.toHaveProperty("forceReleaseClaimId");
      expect(JSON.stringify(entry)).not.toMatch(/provider-holder|private holder reason|binding|d0000000/);
      return entry;
    };
    const owner = await detail(HOLDER);
    expect(owner).toMatchObject({ claim: "own", claimHolder: { kind: "human", accountId: "holder" },
      ownClaim: { claimId: CLAIM_ID, worktreePath: "/code/alpha", expiresAt: new Date(f.world.clock.now + 60_000).toISOString() } });
    expect(owner).not.toHaveProperty("forceReleaseClaimId");
    for (const other of [null, { ...HOLDER, generation: 2 }, { ...HOLDER, id: "another-tab" }]) {
      const row = await detail(other);
      expect(row.claim).toBe("other");
      expect(JSON.stringify(row)).not.toMatch(/ownClaim|claimId|expiresAt|forceReleaseClaimId/);
    }
    f.revoke("holder");
    f.grant("holder", "reader", "project-a");
    const downgraded = await detail(HOLDER);
    expect(downgraded.claim).toBe("own");
    expect(downgraded).not.toHaveProperty("ownClaim");
    expect(downgraded).not.toHaveProperty("claimHolder");
  });

  it("limits the parentless recovery exception to full authority and gates forced release by listener", async () => {
    const f = fixture();
    const credential = "a0000000-0000-4000-8000-000000000001";
    const holder = credentialSession("a0000000-0000-4000-8000-000000000002", "installation_token", credential);
    const claim = f.acquire(f.ids.parentless, "c0000000-0000-4000-8000-000000000002", holder, "/code/loose");
    f.world.verifier.register("installation-owner", "installation_token", credential, { kind: "installation" }, { session: holder });
    const owner = f.world.boundary("token", "api").mint(presented({ bearers: [{ class: "installation_token", secret: "installation-owner" }] }));
    const loose = async (context: AuthenticationContext) => {
      const list = await f.runner.run(f.list, context, {});
      if (!list.ok) throw new Error(list.error.reason);
      const item = list.value.items.find(entry => entry.projectId === null)?.registrations[0];
      if (item) expect(item).not.toHaveProperty("claimHolder");
      return item;
    };
    expect(await loose(owner)).toMatchObject({ claim: "own", ownClaim: { claimId: claim.claimId, worktreePath: claim.worktreePath,
      expiresAt: new Date(claim.expiresAt).toISOString() } });
    for (const caller of [f.world.operator(), f.world.installation("api").context]) {
      expect(await loose(caller)).toMatchObject({ claim: "other", forceReleaseClaimId: claim.claimId });
    }
    const mcp = f.world.installation("mcp").context;
    for (const context of [mcp, mintOfflineContext({ mode: "token", lockHeld: () => true })]) {
      const row = await loose(context);
      expect(row?.claim).toBe("other");
      expect(row).not.toHaveProperty("forceReleaseClaimId");
      expect(row).not.toHaveProperty("ownClaim");
    }
    expect(await loose(f.human("admin", "admin", null))).toBeUndefined();
    const status = await f.runner.run(f.status, mcp, { projectId: "project-a" });
    expect(status.ok).toBe(true);
    expect(JSON.stringify(status)).not.toMatch(/forceReleaseClaimId|expiresAt|ownClaim/);
  });

  it("reports all four holder kinds and omits unavailable account identities", async () => {
    const f = fixture();
    const id = (suffix: string) => `b0000000-0000-4000-8000-00000000000${suffix}`;
    f.acquire(f.ids.beta, id("1"), localOperatorSession(id("2")), "/code/beta");
    f.acquire(f.ids.broken, id("3"), credentialSession(id("4"), "installation_token", id("5")), "/code/broken");
    f.acquire(f.ids.alpha2, id("6"), credentialSession(id("7"), "agent_token", id("8")), "/code/alpha2");
    const kinds = [];
    for (const projectId of ["project-a", "project-b"]) {
      const status = await f.runner.run(f.status, f.world.operator(), { projectId });
      if (!status.ok) throw new Error(status.error.reason);
      for (const row of status.value.registrations) if ("claimHolder" in row) kinds.push(row.claimHolder);
    }
    expect(kinds).toEqual(expect.arrayContaining([{ kind: "installation", accountId: null }, { kind: "operator", accountId: null },
      { kind: "agent", accountId: null }, { kind: "human", accountId: "holder" }]));
  });

  it("rechecks placement at the release time after a claim expires during discovery", async () => {
    const f = fixture();
    f.world.clock.now += 59_999;
    const initial = f.world.clock.now;
    f.git.listTrees.mockImplementation(async path => {
      f.world.clock.now = initial + 1;
      return [f.tree(path, "main")];
    });
    const found = await f.runner.run(f.worktrees, f.world.installation("api").context, { projectId: "project-a" });
    expect(found).toMatchObject({ ok: true, value: { projectId: "project-a" } });
    expect(f.observations.mock.calls.map(([at]) => at)).toEqual([new Date(initial).toISOString(), new Date(initial + 1).toISOString()]);
    expect(() => f.store.claimSlots().readSlot(f.ids.alpha, initial)).toThrow("clock reversal");
  });

  it("validates input with the operation's own parse on every call", async () => {
    const f = fixture(), context = f.world.installation("api").context;
    for (const [operation, input, reason] of [
      [f.list, { limit: 0 }, "invalid_limit"], [f.list, { limit: 101 }, "invalid_limit"], [f.list, { cursor: "" }, "invalid_cursor"], [f.list, { extra: 1 }, "unexpected_input"],
      [f.list, { cursor: "not-a-cursor" }, "invalid_cursor"], [f.status, {}, "invalid_project_id"], [f.status, { projectId: "a b" }, "invalid_project_id"],
      [f.status, { projectId: "project-a", compact: "yes" }, "invalid_input"], [f.worktrees, { projectId: "project-a", extra: true }, "unexpected_input"],
      [f.worktrees, {}, "invalid_project_id"], [f.worktrees, { registrationId: "a b" }, "invalid_registration_id"], [f.worktrees, { projectId: "project-a", insights: 1 }, "invalid_input"],
      [f.worktrees, { projectId: "project-a", registrationId: f.ids.alpha }, "unexpected_input"], [f.worktrees, { projectId: "project-a", afterWorktreePath: "/code/alpha" }, "unexpected_input"],
      [f.worktrees, { registrationId: f.ids.alpha, afterWorktreePath: "relative" }, "invalid_cursor"],
    ] as const) {
      expect(await f.runner.run(operation as unknown as Operation<unknown, unknown, object>, context, input), JSON.stringify(input)).toMatchObject({ ok: false, error: { category: "invalid_request", reason } });
    }
  });

  it("is never registered on the worker listener", async () => {
    const f = fixture();
    expect(f.registry.idsOn("worker")).toEqual([]);
    expect(f.registry.idsOn("api")).toEqual(["project.list", "project.status", "project.worktrees"]);
    for (const [operation, input] of [[f.list, {}], [f.status, { projectId: "project-a" }], [f.worktrees, { projectId: "project-a" }]] as const) {
      expect(await f.runner.run(operation as unknown as Operation<unknown, unknown, object>, f.world.installation("worker").context, input))
        .toMatchObject({ ok: false, error: { category: "not_found", reason: "operation_not_registered" } });
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it("releases only allowlisted worktree fields and reports a failed discovery without its cause", async () => {
    const f = fixture();
    const found = await f.runner.run(f.worktrees, f.agent("reader", "reader", "project-b"), { projectId: "project-b" });
    if (!found.ok) throw new Error(found.error.reason);
    const byId = Object.fromEntries(found.value.registrations.map(entry => [entry.registrationId, entry]));
    expect(byId[f.ids.beta]).toEqual({ registrationId: f.ids.beta, discovery: "complete", worktreesTruncated: false, worktrees: [
      { path: "/code/beta", branch: "main", head: "a".repeat(40), shortHead: "aaaaaaaa", detached: false, locked: false, prunable: false, dirty: true },
      { path: "/code/beta-feature", branch: "feature", head: "a".repeat(40), shortHead: "aaaaaaaa", detached: false, locked: false, prunable: false, dirty: true },
    ] });
    expect(byId[f.ids.broken]).toEqual({ registrationId: f.ids.broken, discovery: "unavailable", worktrees: [], worktreesTruncated: false });
    expect(JSON.stringify(found.value)).not.toMatch(/statusError|private|insights/);
    expect(f.git.branchFacts).not.toHaveBeenCalled();
  });

  it("coalesces concurrent discovery of one repository and discovers again on the next call", async () => {
    const f = fixture(), gate = deferred<unknown[]>();
    f.gates.set("/code/beta", gate);
    const context = f.world.installation("api").context;
    const first = f.runner.run(f.worktrees, context, { projectId: "project-b" }), second = f.runner.run(f.worktrees, context, { projectId: "project-b" });
    await vi.waitFor(() => expect(f.discovery.inFlight).toBe(1));
    gate.resolve([f.tree("/code/beta", "main")]);
    expect((await first).ok && (await second).ok).toBe(true);
    expect(f.git.listTrees.mock.calls.filter(([path]) => path === "/code/beta")).toHaveLength(1);
    f.gates.delete("/code/beta");
    await f.runner.run(f.worktrees, context, { projectId: "project-b" });
    expect(f.git.listTrees.mock.calls.filter(([path]) => path === "/code/beta")).toHaveLength(2);
  });

  it("releases nothing when authority is revoked while discovery waits", async () => {
    const f = fixture(), gate = deferred<unknown[]>();
    f.gates.set("/code/beta", gate);
    const reader = f.agent("reader", "reader", "project-b");
    const pending = f.runner.run(f.worktrees, reader, { projectId: "project-b" });
    await vi.waitFor(() => expect(f.discovery.inFlight).toBe(1));
    f.revoke("reader");
    gate.resolve([f.tree("/code/beta", "main")]);
    expect(await pending).toEqual(notFound);
  });

  it("refuses a registration moved or repointed while discovery waits", async () => {
    const f = fixture(), gate = deferred<unknown[]>();
    f.gates.set("/code/beta", gate);
    const context = f.world.installation("api").context;
    const pending = f.runner.run(f.worktrees, context, { projectId: "project-b" });
    await vi.waitFor(() => expect(f.discovery.inFlight).toBe(1));
    // The project slot itself is unchanged: only the registration check catches the move.
    f.reparent(f.ids.beta, "project-a");
    gate.resolve([f.tree("/code/beta", "main")]);
    expect(await pending).toMatchObject({ ok: false, error: { category: "conflict", reason: "resource_changed" } });
  });

  it("cancels one waiter without cancelling the shared discovery of another", async () => {
    const f = fixture(), gate = deferred<unknown[]>();
    f.gates.set("/code/beta", gate);
    const context = f.world.installation("api").context, abort = new AbortController();
    const cancelled = f.runner.run(f.worktrees, context, { projectId: "project-b" }, { signal: abort.signal });
    const kept = f.runner.run(f.worktrees, context, { projectId: "project-b" });
    await vi.waitFor(() => expect(f.discovery.inFlight).toBe(1));
    abort.abort();
    expect(await cancelled).toMatchObject({ ok: false, error: { category: "unavailable", reason: "request_cancelled", retry: "retry" } });
    gate.resolve([f.tree("/code/beta", "main")]);
    expect(await kept).toMatchObject({ ok: true });
    expect(f.git.listTrees.mock.calls.filter(([path]) => path === "/code/beta")).toHaveLength(1);
  });

  it("bounds registrations per project and refuses discovery beyond the in-flight bound", async () => {
    const f = fixture();
    for (let i = 0; i < MAX_PROJECT_REGISTRATIONS + 1; i++) {
      const id = addRegistration(f.store, { name: `many-${i}`, repositoryPath: `/code/many-${i}`, port: ports++, executable: "node", args: [] }).id;
      f.reparent(id, "project-empty");
    }
    const status = await f.runner.run(f.status, f.world.installation("api").context, { projectId: "project-empty" });
    expect(status.ok && [status.value.registrations.length, status.value.registrationsTruncated]).toEqual([MAX_PROJECT_REGISTRATIONS, true]);
  });

  it("spends one budget of status reads across the project's registrations, after listing all of them", async () => {
    const f = fixture();
    const many = (path: string, count: number) => Array.from({ length: count }, (_, i) => f.tree(`${path}/t${String(i).padStart(2, "0")}`, `b${i}`));
    f.gates.set("/code/alpha", { ...deferred<unknown[]>(), promise: Promise.resolve(many("/code/alpha", 40)) });
    f.gates.set("/code/alpha2", { ...deferred<unknown[]>(), promise: Promise.resolve(many("/code/alpha2", 40)) });
    const order: string[] = [];
    f.git.listTrees.mockImplementation(async (path: string) => { order.push(`list ${path}`); return f.gates.get(path)!.promise; });
    f.git.worktreeDirty.mockImplementation(async (path: string) => { order.push(`status ${path}`); return false; });
    const found = await f.runner.run(f.worktrees, f.world.installation("api").context, { projectId: "project-a" });
    if (!found.ok) throw new Error(found.error.reason);
    // Every listing came before the first status read, and only the budget was read.
    expect(order.slice(0, 2).sort()).toEqual(["list /code/alpha", "list /code/alpha2"]);
    expect(f.git.worktreeDirty).toHaveBeenCalledTimes(MAX_PROJECT_WORKTREES);
    // The budget goes in registration order: the first keeps all 40 trees, the second the rest.
    const [first, second] = found.value.registrations;
    expect([first.worktrees.length, first.worktreesTruncated, first.discovery]).toEqual([40, false, "complete"]);
    expect([second.worktrees.length, second.worktreesTruncated, second.discovery]).toEqual([MAX_PROJECT_WORKTREES - 40, true, "complete"]);
    // Exactly the released trees were read, nothing past the budget.
    expect(new Set(f.git.worktreeDirty.mock.calls.map(([path]) => path))).toEqual(new Set(found.value.registrations.flatMap(entry => entry.worktrees.map(tree => tree.path))));
  });
});

describe("reads that replace the dashboard snapshot (D3-8b)", () => {
  const trees = async (f: Fixture, context: AuthenticationContext, input: Record<string, unknown>) => {
    const found = await f.runner.run(f.worktrees, context, input);
    if (!found.ok) throw new Error(found.error.reason);
    return found.value;
  };

  it("discovers one registration by its ID under the project's rules, and a parentless one for full authority only", async () => {
    const f = fixture(), installation = f.world.installation("api").context, reader = f.agent("reader", "reader");
    expect(await trees(f, reader, { registrationId: f.ids.alpha })).toMatchObject({ projectId: "project-a", registrationsTruncated: false,
      registrations: [{ registrationId: f.ids.alpha, discovery: "complete", worktrees: [{ path: "/code/alpha" }, { path: "/code/alpha-feature" }] }] });
    expect(f.git.listTrees.mock.calls.map(([path]) => path)).toEqual(["/code/alpha"]);
    expect(await trees(f, installation, { registrationId: f.ids.parentless })).toMatchObject({ projectId: null, registrations: [{ registrationId: f.ids.parentless }] });
    f.git.listTrees.mockClear();
    for (const context of [reader, f.human("admin", "admin", null)]) {
      for (const registrationId of [f.ids.parentless, "missing"]) expect(await f.runner.run(f.worktrees, context, { registrationId })).toEqual(notFound);
    }
    expect(await f.runner.run(f.worktrees, reader, { registrationId: f.ids.beta })).toEqual(notFound);
    expect(await f.runner.run(f.worktrees, f.agent("secrets-only", "secrets"), { registrationId: f.ids.alpha })).toMatchObject({ ok: false, error: { category: "forbidden" } });
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it("releases nothing of one registration that moved, was repointed or detached while its discovery waited", async () => {
    for (const [change, reason] of [
      [(f: Fixture) => f.reparent(f.ids.beta, "project-a"), "resource_changed"],
      [(f: Fixture) => { f.database.prepare("UPDATE projects SET repository_path='/code/elsewhere' WHERE id=?").run(f.ids.beta); }, "resource_changed"],
      [(f: Fixture) => { f.store.removeProject(f.ids.beta, "fixture"); }, "resource_not_found"],
    ] as const) {
      const f = fixture(), gate = deferred<unknown[]>();
      f.gates.set("/code/beta", gate);
      const pending = f.runner.run(f.worktrees, f.world.installation("api").context, { registrationId: f.ids.beta });
      await vi.waitFor(() => expect(f.discovery.inFlight).toBe(1));
      change(f);
      gate.resolve([f.tree("/code/beta", "main")]);
      expect(await pending).toMatchObject({ ok: false, error: { reason } });
    }
  });

  it("continues one registration's listing after a tree, in Git's order", async () => {
    const f = fixture(), context = f.world.installation("api").context;
    const all = Array.from({ length: MAX_PROJECT_WORKTREES + 2 }, (_, i) => f.tree(`/code/beta/${i}`, `b${i}`));
    f.git.listTrees.mockResolvedValue(all);
    const first = (await trees(f, context, { registrationId: f.ids.beta })).registrations[0];
    expect([first.worktrees.length, first.worktreesTruncated]).toEqual([MAX_PROJECT_WORKTREES, true]);
    const next = (await trees(f, context, { registrationId: f.ids.beta, afterWorktreePath: first.worktrees.at(-1)!.path })).registrations[0];
    expect([next.worktrees.map(tree => tree.path), next.worktreesTruncated]).toEqual([all.slice(MAX_PROJECT_WORKTREES).map(tree => tree.path), false]);
    expect(await f.runner.run(f.worktrees, context, { registrationId: f.ids.beta, afterWorktreePath: "/code/beta/gone" }))
      .toMatchObject({ ok: false, error: { category: "conflict", reason: "resource_changed" } });
  });

  it("releases insights only when asked, with the recorded launch, and an unknown fact as null, never as false", async () => {
    const f = fixture(), reader = f.agent("reader", "reader");
    f.store.recordProjectEvent(f.ids.alpha, "worktree.launched", "fixture", { worktreePath: "/code/alpha-feature" });
    const insights = async () => (await trees(f, reader, { registrationId: f.ids.alpha, insights: true })).registrations[0].worktrees.map(tree => tree.insights);
    expect(await insights()).toEqual([
      { lastCommitAt: AT, merged: false, mergedInto: "main", isDefaultBranch: true, lastLaunchedAt: null },
      { lastCommitAt: AT, merged: true, mergedInto: "main", isDefaultBranch: false, lastLaunchedAt: expect.any(String) },
    ]);
    // A launch from the same path belongs to the registration it was recorded for.
    const other = await trees(f, reader, { projectId: "project-a", insights: true });
    expect(other.registrations.find(entry => entry.registrationId === f.ids.alpha2)!.worktrees.map(tree => tree.insights?.lastLaunchedAt)).toEqual([null, null]);
    f.git.branchFacts.mockRejectedValueOnce(new Error("private"));
    const unknown = { lastCommitAt: null, merged: null, mergedInto: null, isDefaultBranch: null };
    expect(await insights()).toEqual([{ ...unknown, lastLaunchedAt: null }, { ...unknown, lastLaunchedAt: expect.any(String) }]);
    f.git.branchFacts.mockResolvedValueOnce(new Map([["main", { lastCommitAt: AT, merged: undefined, mergedInto: null, isDefaultBranch: "no" }]]));
    expect((await trees(f, reader, { registrationId: f.ids.alpha, insights: true })).registrations[0]).toMatchObject({ discovery: "unavailable", worktrees: [] });
  });

  it("classifies a failed start, and releases its redacted output only with logs:read and the repository path only with config:read", async () => {
    const f = fixture(), secret = `wsi_${"a".repeat(8)}-0000-4000-8000-${"b".repeat(12)}_${"c".repeat(64)}`;
    const summaries = f.placement.statusSummary as unknown as ReturnType<typeof vi.fn>;
    const fail = (failure: object) => summaries.mockImplementation(() => ({ phase: "failed", worktreePath: null, startedAt: null, ...failure }));
    const context = f.world.installation("api").context;
    // Every role with project:read also holds both gated permissions today, so the projection is given a caller without one.
    const detail = async (denied?: string) => {
      const gated = new OperationRegistry().register({ ...f.status,
        project: (result: Parameters<typeof f.status.project>[0], release: ReleaseContext) => f.status.project(result, { ...release, can: (permission, project) => permission !== denied && release.can(permission, project) }) });
      const status = await f.runner.run(gated, context, { projectId: "project-a" });
      if (!status.ok) throw new Error(status.error.reason);
      return status.value.registrations.find(row => row.registrationId === f.ids.alpha) as unknown as Record<string, unknown>;
    };
    fail({ failureCode: "process_exit", failureDetails: `exit_code=1 ${secret} ${"x".repeat(5_000)}` });
    const full = await detail();
    expect(full).toMatchObject({ repositoryPath: "/code/alpha", failure: { code: "process_exit", details: expect.stringContaining("exit_code=1 [controller-credential]") } });
    expect((full.failure as { details: string }).details.length).toBeLessThanOrEqual(4_000);
    expect(await detail("logs:read")).toMatchObject({ repositoryPath: "/code/alpha", failure: { code: "process_exit" } });
    expect((await detail("logs:read")).failure).not.toHaveProperty("details");
    expect(await detail("config:read")).not.toHaveProperty("repositoryPath");
    // An unclassified or unknown failure is `unknown`; without a failed phase there is none.
    for (const failure of [{}, { failureCode: null }, { failureCode: "runtime_error", failureDetails: null }]) {
      fail(failure);
      expect((await detail()).failure).toEqual({ code: "unknown" });
    }
    summaries.mockImplementation(() => ({ phase: "running", worktreePath: null, startedAt: AT, failureCode: "process_exit", failureDetails: "stale" }));
    expect((await detail()).failure).toBeNull();
  });

  it("gives a parentless list item the detail it has no page for, and no other item", async () => {
    const f = fixture();
    const listed = await f.runner.run(f.list, f.world.installation("api").context, {});
    if (!listed.ok) throw new Error(listed.error.reason);
    const detail = { selectedWorktreePath: null, startedAt: null, managedServer: true, failure: null, repositoryPath: "/code/loose" };
    for (const item of listed.value.items) for (const registration of item.registrations) {
      if (item.projectId === null) expect(registration).toMatchObject(detail);
      else for (const field of Object.keys(detail)) expect(registration, field).not.toHaveProperty(field);
    }
  });
});

describe("project.status workers (D3-12)", () => {
  const worker = (workerId: string, accountId: string | null) => ({ workerId, name: `Name ${workerId}`, presetIds: ["node:test"], lastContactAt: null, connected: false, accountId: accountId as never,
    // A field outside the allowlist: it must never be released.
    generation: 3 });
  const read = async (f: Fixture, context: AuthenticationContext, input: object = {}) => {
    const result = await f.runner.run(f.status, context, { projectId: "project-a", ...input });
    if (!result.ok) throw new Error(result.error.reason);
    return result.value;
  };

  it("are shown to those who may run the project's tests, the executor's account to those who manage workers", async () => {
    const rows = vi.fn(() => [worker("w-1", "exe"), worker("w-2", "gone"), worker("w-3", null)]);
    const f = fixture(undefined, rows);
    f.agent("exe", "executor"); f.agent("gone");
    const { accountId: _accountId, generation: _generation, ...shown } = worker("w-1", "exe"); void _accountId; void _generation;
    // An installation executes in the modes without accounts alone, an account with its role on the project.
    expect((await read(f, f.agent("runner", "operator"))).workers).toEqual([
      { ...shown, ready: true }, { ...shown, workerId: "w-2", name: "Name w-2", ready: false }, { ...shown, workerId: "w-3", name: "Name w-3", ready: false },
    ]);
    expect((await read(f, f.human("ada", "admin", null))).workers?.map(each => each.accountId)).toEqual(["exe", "gone", null]);
    rows.mockClear();
    expect(await read(f, f.human("rita", "reader"))).not.toHaveProperty("workers");
    expect(await read(f, f.agent("compact", "operator"), { compact: true })).not.toHaveProperty("workers");
    expect(rows).not.toHaveBeenCalled();
  });

  it("are ready by the mode they execute in, on an active project", async () => {
    const f = fixture(undefined, () => [worker("w-1", "exe"), worker("w-3", null)]);
    f.agent("exe", "executor"); f.grant("exe", "executor", "project-archived");
    const ready = async (context: AuthenticationContext, projectId = "project-a") => (await read(f, context, { projectId })).workers?.map(each => each.ready);
    // The grant outlives account mode; the account does not execute in token mode.
    expect(await ready(f.world.installation("api").context)).toEqual([false, true]);
    expect(await ready(f.human("ada", "admin", null))).toEqual([true, false]);
    expect(await ready(f.human("eve", "admin", null), "project-archived")).toEqual([false, false]);
  });

  it("fails closed when they cannot be read", async () => {
    const f = fixture(undefined, () => { throw new Error("disk /secret"); });
    expect(await f.runner.run(f.status, f.agent("runner", "operator"), { projectId: "project-a" })).toMatchObject({ ok: false, error: { category: "internal", reason: "worker_read_failed" } });
  });
});

describe("project.status registration pages and mapping versions (D3-3b)", () => {
  type StatusRun = RunResult<ProjectStatusResult>;
  /** `count` registrations under `parent`, in registration ID order. */
  const many = (f: Fixture, count: number, parent = "project-empty") => Array.from({ length: count }, (_, i) => {
    const id = addRegistration(f.store, { name: `page-${i}`, repositoryPath: `/code/page-${i}`, port: ports++, executable: "node", args: ["--page", String(i)] }).id;
    f.reparent(id, parent);
    return id;
  }).sort();
  const ok = (result: StatusRun) => { if (!result.ok) throw new Error(result.error.reason); return result.value; };
  const idsOf = (value: ProjectStatusResult) => value.registrations.map(registration => registration.registrationId as string);
  const stored = (f: Fixture, id: string) => (f.database.prepare("SELECT mapping_version AS version FROM projects WHERE id=?").get(id) as { version: number }).version;
  /** Every page of one project, following the last ID of each truncated page. */
  async function pages(f: Fixture, context: AuthenticationContext, input: Record<string, unknown>) {
    const seen: Array<[string[], boolean]> = [];
    let after: string | undefined;
    for (;;) {
      const value = ok(await f.runner.run(f.status, context, { ...input, ...(after === undefined ? {} : { afterRegistrationId: after }) }));
      seen.push([idsOf(value), value.registrationsTruncated]);
      if (!value.registrationsTruncated) return seen;
      after = idsOf(value).at(-1);
    }
  }

  it("pages past the first 16 registrations with an exclusive keyset, compact and detail alike, reading placement only for the page", async () => {
    const f = fixture(), installation = f.world.installation("api").context;
    const all = many(f, 2 * MAX_PROJECT_REGISTRATIONS + 1);
    const expected: Array<[string[], boolean]> = [
      [all.slice(0, MAX_PROJECT_REGISTRATIONS), true], [all.slice(MAX_PROJECT_REGISTRATIONS, 2 * MAX_PROJECT_REGISTRATIONS), true], [all.slice(2 * MAX_PROJECT_REGISTRATIONS), false],
    ];
    expect(await pages(f, installation, { projectId: "project-empty", compact: true })).toEqual(expected);
    expect(await pages(f, installation, { projectId: "project-empty" })).toEqual(expected);
    // `registrationsTruncated` means more after this page: exactly 16 left is a full last page, after the last ID an empty one.
    const tail = ok(await f.runner.run(f.status, installation, { projectId: "project-empty", afterRegistrationId: all[MAX_PROJECT_REGISTRATIONS] }));
    expect([idsOf(tail), tail.registrationsTruncated]).toEqual([all.slice(MAX_PROJECT_REGISTRATIONS + 1), false]);
    const end = ok(await f.runner.run(f.status, installation, { projectId: "project-empty", afterRegistrationId: all.at(-1), compact: true }));
    expect(end).toMatchObject({ projectId: "project-empty", registrations: [], registrationsTruncated: false, compact: true });
    // A later page keeps the detail projection and its gates.
    const second = ok(await f.runner.run(f.status, installation, { projectId: "project-empty", afterRegistrationId: all[MAX_PROJECT_REGISTRATIONS - 1] }));
    for (const entry of second.registrations as unknown as Record<string, unknown>[]) {
      expect(entry).toMatchObject({ managedServer: true, launch: { executable: "node", args: ["--page", expect.any(String)] }, mappingVersion: stored(f, entry.registrationId as string) });
    }
    // Placement is read only for the registrations of the page asked for.
    const summaries = f.placement.statusSummary as unknown as ReturnType<typeof vi.fn>;
    summaries.mockClear();
    ok(await f.runner.run(f.status, installation, { projectId: "project-empty", afterRegistrationId: all[2], compact: true }));
    expect(summaries.mock.calls.map(([id]) => id)).toEqual(all.slice(3, 3 + MAX_PROJECT_REGISTRATIONS));
  });

  it("starts after an anchor that names no registration, another project's, or one that left the project between pages", async () => {
    const f = fixture(), installation = f.world.installation("api").context;
    const all = many(f, MAX_PROJECT_REGISTRATIONS + 4);
    const after = async (anchor: string) => {
      const value = ok(await f.runner.run(f.status, installation, { projectId: "project-empty", compact: true, afterRegistrationId: anchor }));
      return [idsOf(value), value.registrationsTruncated];
    };
    const expected = (anchor: string) => {
      const rest = all.filter(id => id > anchor);
      return [rest.slice(0, MAX_PROJECT_REGISTRATIONS), rest.length > MAX_PROJECT_REGISTRATIONS];
    };
    for (const anchor of [`${all[5]}0`, "0", "zz", f.ids.beta, f.ids.parentless, "x".repeat(160)]) expect(await after(anchor), anchor).toEqual(expected(anchor));
    expect(await after("0")).toEqual([all.slice(0, MAX_PROJECT_REGISTRATIONS), true]);
    expect(await after("zz")).toEqual([[], false]);
    // The anchor moves to another project and an earlier registration is detached: the next page still starts after the anchor.
    const anchor = all[MAX_PROJECT_REGISTRATIONS - 1];
    f.reparent(anchor, "project-b");
    f.reparent(all[3], null);
    expect(await after(anchor)).toEqual([all.slice(MAX_PROJECT_REGISTRATIONS), false]);
    const remaining = all.filter(id => id !== anchor && id !== all[3]);
    expect(await pages(f, installation, { projectId: "project-empty" }))
      .toEqual([[remaining.slice(0, MAX_PROJECT_REGISTRATIONS), true], [remaining.slice(MAX_PROJECT_REGISTRATIONS), false]]);
  });

  it("refuses a malformed anchor as invalid_cursor before resolving the project, accepts null as absent, and changes no other read", async () => {
    const f = fixture(), installation = f.world.installation("api").context, zero = f.agent("zero");
    for (const bad of ["", "a b", "../x", "-lead", "x".repeat(161), 7, true, {}, [], ["x"]]) {
      for (const [context, projectId] of [[installation, "project-a"], [installation, "nope"], [zero, "project-a"]] as const) {
        expect(await f.runner.run(f.status, context, { projectId, afterRegistrationId: bad }), `${JSON.stringify(bad)} ${projectId}`)
          .toMatchObject({ ok: false, error: { category: "invalid_request", reason: "invalid_cursor" } });
      }
    }
    expect(f.placement.statusSummary).not.toHaveBeenCalled();
    for (const compact of [true, false]) {
      expect(await f.runner.run(f.status, installation, { projectId: "project-a", compact, afterRegistrationId: null }))
        .toEqual(await f.runner.run(f.status, installation, { projectId: "project-a", compact }));
    }
    // The anchor belongs to project.status only.
    expect(await f.runner.run(f.list as unknown as Operation<unknown, unknown, object>, installation, { afterRegistrationId: f.ids.alpha }))
      .toMatchObject({ ok: false, error: { category: "invalid_request", reason: "unexpected_input" } });
    expect(await f.runner.run(f.worktrees as unknown as Operation<unknown, unknown, object>, installation, { projectId: "project-a", afterRegistrationId: f.ids.alpha }))
      .toMatchObject({ ok: false, error: { category: "invalid_request", reason: "unexpected_input" } });
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it("releases each registration's stored mapping version on list, detail and compact, apart from the project revision, and a move advances it", async () => {
    const f = fixture(), installation = f.world.installation("api").context;
    const listed = await f.runner.run(f.list, installation, {});
    if (!listed.ok) throw new Error(listed.error.reason);
    const entries = listed.value.items.flatMap(item => item.registrations);
    expect(entries.map(entry => entry.registrationId).sort()).toEqual(Object.values(f.ids).sort());
    for (const entry of entries) expect([entry.registrationId, entry.mappingVersion]).toEqual([entry.registrationId, stored(f, entry.registrationId)]);
    // The parentless item carries its version too, to full authority.
    expect(listed.value.items.find(item => item.projectId === null)?.registrations).toEqual([expect.objectContaining({ registrationId: f.ids.parentless, mappingVersion: stored(f, f.ids.parentless) })]);
    for (const compact of [true, false]) {
      const status = ok(await f.runner.run(f.status, installation, { projectId: "project-a", compact }));
      expect(status.revision).toBe(1);
      expect(status.registrations.map(entry => [entry.registrationId, entry.mappingVersion])).toEqual([f.ids.alpha, f.ids.alpha2].sort().map(id => [id, stored(f, id)]));
      // Every row was stamped and then reparented, so no version coincides with the revision.
      for (const entry of status.registrations) expect(entry.mappingVersion).toBeGreaterThan(status.revision);
    }
    const before = stored(f, f.ids.alpha2);
    f.reparent(f.ids.alpha2, "project-b");
    const moved = ok(await f.runner.run(f.status, installation, { projectId: "project-b", compact: true }));
    const entry = moved.registrations.find(registration => registration.registrationId === f.ids.alpha2);
    expect(entry?.mappingVersion).toBe(stored(f, f.ids.alpha2));
    expect(entry!.mappingVersion!).toBeGreaterThan(before);
    expect(idsOf(ok(await f.runner.run(f.status, installation, { projectId: "project-a" })))).toEqual([f.ids.alpha]);
  });

  it("releases an unstamped stored row with mappingVersion null, as a parentless item to full authority only", async () => {
    // Schema 49 with a registration, then the structural steps: the row keeps 0 in both stamps and no parent.
    const database = schemaAt49(unmanagedFixtureDatabase());
    try {
      database.prepare(`INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
        VALUES('legacy','legacy','/code/legacy',5499,'node','[]','/',45000,?,?)`).run(AT, AT);
      initializeSchema(database, false, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
      expect(database.prepare("SELECT parent_project_id AS parent,mapping_version AS version FROM projects WHERE id='legacy'").get()).toEqual({ parent: null, version: 0 });
      const world = createWorld();
      const placement = { statusSummary: vi.fn(() => ({ phase: "stopped", worktreePath: null, startedAt: null })) };
      const reads = createProjectReads({ catalog: Object.assign(new ProjectCatalogQueries(database), { launches: () => ({}) }), placement, discovery: { discover: vi.fn(async () => []) } });
      const list = new OperationRegistry().register(reads.list);
      const runner = new OperationRunner({ ...world.runtime(), grants: sqliteGrants(new AccountGrantsQueries(database)),
        resolver: new SqliteResourceResolver(new ProjectDirectoryQueries(database)) });
      for (const context of [world.installation("api").context, world.operator()]) {
        expect(await runner.run(list, context, {})).toEqual({ ok: true, replayed: false, value: { nextCursor: null, items: [{
          projectId: null, name: "legacy", status: null, registrationsTruncated: false,
          registrations: [{ registrationId: "legacy", name: "legacy", port: 5499, phase: "stopped", worktreePath: null, claim: "none", mappingVersion: null,
            selectedWorktreePath: null, startedAt: null, managedServer: true, failure: null, repositoryPath: "/code/legacy" }],
        }] } });
      }
    } finally {
      database.close();
    }
  });

  it("keeps project visibility, permission gates and parentless restrictions on every page", async () => {
    const f = fixture(), installation = f.world.installation("api").context;
    const all = [f.ids.alpha, f.ids.alpha2, ...many(f, MAX_PROJECT_REGISTRATIONS + 2, "project-a")].sort();
    const reader = f.agent("reader", "reader");
    // The reader pages its own project in full, with launch (config:read) and never a holder (no claims:manage).
    expect((await pages(f, reader, { projectId: "project-a" })).flatMap(([ids]) => ids)).toEqual(all);
    const second = ok(await f.runner.run(f.status, reader, { projectId: "project-a", afterRegistrationId: all[MAX_PROJECT_REGISTRATIONS - 1] }));
    for (const entry of second.registrations) expect(entry).toHaveProperty("launch");
    for (const entry of [...ok(await f.runner.run(f.status, reader, { projectId: "project-a" })).registrations, ...second.registrations]) expect(entry).not.toHaveProperty("claimHolder");
    // Its list holds the project's first page and no parentless item; full authority sees that item with its version.
    const listed = await f.runner.run(f.list, reader, {});
    if (!listed.ok) throw new Error(listed.error.reason);
    expect(listed.value.items.map(item => [item.projectId, item.registrations.map(r => r.registrationId), item.registrationsTruncated]))
      .toEqual([["project-a", all.slice(0, MAX_PROJECT_REGISTRATIONS), true]]);
    const full = await f.runner.run(f.list, installation, {});
    expect(full.ok && full.value.items.filter(item => item.projectId === null)).toEqual([expect.objectContaining({ registrations: [expect.objectContaining({ registrationId: f.ids.parentless })] })]);
    // No project page reaches the parentless registration, and its ID names no project.
    for (const anchor of ["0", f.ids.parentless]) {
      expect(idsOf(ok(await f.runner.run(f.status, installation, { projectId: "project-a", afterRegistrationId: anchor })))).not.toContain(f.ids.parentless);
    }
    expect(await f.runner.run(f.status, installation, { projectId: f.ids.parentless, afterRegistrationId: "0" })).toEqual(notFound);
    // A hidden project answers like a missing one whatever the anchor, even one of its own registrations.
    for (const anchor of [f.ids.beta, "0", all[0]]) {
      expect(await f.runner.run(f.status, reader, { projectId: "project-b", afterRegistrationId: anchor })).toEqual(notFound);
      expect(await f.runner.run(f.status, reader, { projectId: "nope", afterRegistrationId: anchor })).toEqual(notFound);
    }
    // Visible without project:read is forbidden on a later page too.
    expect(await f.runner.run(f.status, f.agent("secrets-only", "secrets"), { projectId: "project-a", afterRegistrationId: all[0] }))
      .toMatchObject({ ok: false, error: { category: "forbidden", reason: "permission_denied" } });
    // Authority is decided on every page: revoked between pages, the next one is the missing-resource answer.
    f.revoke("reader");
    expect(await f.runner.run(f.status, reader, { projectId: "project-a", afterRegistrationId: all[MAX_PROJECT_REGISTRATIONS - 1] })).toEqual(notFound);
  });
});

describe("CoalescingWorktreeDiscovery (D2a)", () => {
  const fact = (path: string) => ({ path, branch: "main", head: "c".repeat(40), shortHead: "cccccccc", detached: false, locked: false, prunable: false });
  function git() {
    const signals = new Map<string, AbortSignal>();
    const listTrees = vi.fn(async (path: string, options: { signal: AbortSignal }): Promise<unknown[]> => { signals.set(`list ${path}`, options.signal); return [fact(`${path}/main`), fact(`${path}/b`)]; });
    const worktreeDirty = vi.fn(async (path: string, options: { signal: AbortSignal }) => { signals.set(`status ${path}`, options.signal); return path.endsWith("/b"); });
    return { listTrees, worktreeDirty, signals } satisfies WorktreeGit & { signals: Map<string, AbortSignal> };
  }
  const never = <T>() => new Promise<T>(() => undefined);

  it("reports status failures as partial with dirty null and failed listings as unavailable, without causes", async () => {
    const reader = git();
    reader.listTrees.mockImplementation(async (path: string) => { if (path === "/gone") throw new Error("fatal: /secret"); return [fact(`${path}/main`), fact(`${path}/b`)]; });
    reader.worktreeDirty.mockImplementation(async (path: string) => { if (path === "/r/b") throw new Error("private"); return false; });
    const found = await new CoalescingWorktreeDiscovery(reader).discover(["/r", "/gone"], 64, new AbortController().signal);
    expect(found).toEqual([
      { state: "partial", truncated: false, worktrees: [{ ...fact("/r/main"), dirty: false }, { ...fact("/r/b"), dirty: null }] },
      { state: "unavailable" },
    ]);
  });

  it("refuses a call beyond the listing or status bound before starting anything new", async () => {
    const reader = git(), signal = new AbortController().signal;
    reader.listTrees.mockImplementation(() => never());
    const listings = new CoalescingWorktreeDiscovery(reader, { maxRepositories: 1 });
    void listings.discover(["/one"], 64, signal).catch(() => undefined);
    await expect(listings.discover(["/two"], 64, signal)).rejects.toMatchObject({ category: "busy", reason: "discovery_capacity", retry: "retry" });
    expect(reader.listTrees.mock.calls.map(([path]) => path)).toEqual(["/one"]);

    const slow = git();
    slow.worktreeDirty.mockImplementation(() => never());
    const statuses = new CoalescingWorktreeDiscovery(slow, { maxStatuses: 2 });
    void statuses.discover(["/one"], 64, signal).catch(() => undefined);
    await vi.waitFor(() => expect(statuses.statusesInFlight).toBe(2));
    await expect(statuses.discover(["/two"], 64, signal)).rejects.toMatchObject({ category: "busy", reason: "discovery_capacity" });
    expect(slow.worktreeDirty).toHaveBeenCalledTimes(2);
  });

  it("answers Git admission capacity as busy, never as a failed discovery", async () => {
    const reader = git();
    reader.listTrees.mockRejectedValue(new GitCommandCapacityError());
    await expect(new CoalescingWorktreeDiscovery(reader).discover(["/r"], 64, new AbortController().signal))
      .rejects.toMatchObject({ category: "busy", reason: "discovery_capacity", retry: "retry" });
    const statuses = git();
    statuses.worktreeDirty.mockRejectedValue(new GitCommandCapacityError());
    await expect(new CoalescingWorktreeDiscovery(statuses).discover(["/r"], 64, new AbortController().signal))
      .rejects.toMatchObject({ category: "busy", reason: "discovery_capacity" });
  });

  it("shares listings and status reads in flight, and aborts a shared read only when its last caller leaves", async () => {
    const reader = git(), gate = deferred<unknown[]>();
    reader.listTrees.mockImplementation(async (path: string, options: { signal: AbortSignal }) => { reader.signals.set(`list ${path}`, options.signal); return gate.promise; });
    const discovery = new CoalescingWorktreeDiscovery(reader);
    const first = new AbortController(), second = new AbortController();
    const left = discovery.discover(["/r"], 64, first.signal), kept = discovery.discover(["/r"], 64, second.signal);
    await vi.waitFor(() => expect(discovery.inFlight).toBe(1));
    first.abort();
    await expect(left).rejects.toMatchObject({ category: "unavailable", reason: "request_cancelled" });
    expect(reader.signals.get("list /r")!.aborted).toBe(false);
    gate.resolve([fact("/r/main"), fact("/r/b")]);
    expect(await kept).toEqual([{ state: "complete", truncated: false, worktrees: [{ ...fact("/r/main"), dirty: false }, { ...fact("/r/b"), dirty: true }] }]);
    expect(reader.listTrees).toHaveBeenCalledTimes(1);
    expect([discovery.inFlight, discovery.statusesInFlight]).toEqual([0, 0]);

    // Two calls reaching the same status reads share them.
    const statusGate = deferred<boolean>();
    reader.worktreeDirty.mockImplementation(() => statusGate.promise);
    const a = discovery.discover(["/s"], 64, new AbortController().signal), b = discovery.discover(["/s"], 64, new AbortController().signal);
    await vi.waitFor(() => expect(discovery.statusesInFlight).toBe(2));
    statusGate.resolve(false);
    expect((await a)[0]).toEqual((await b)[0]);
    expect(reader.worktreeDirty).toHaveBeenCalledTimes(2 + 2);

    // The only caller leaving aborts the Git read, and the next call starts a new one.
    reader.listTrees.mockImplementation(async (path: string, options: { signal: AbortSignal }) => { reader.signals.set(`list ${path}`, options.signal); return never(); });
    const alone = new AbortController();
    const abandoned = discovery.discover(["/t"], 64, alone.signal);
    await vi.waitFor(() => expect(discovery.inFlight).toBe(1));
    alone.abort();
    await expect(abandoned).rejects.toMatchObject({ reason: "request_cancelled" });
    expect(reader.signals.get("list /t")!.aborted).toBe(true);
    expect(discovery.inFlight).toBe(0);
  });

  it("releases trees whose status is still pending at the time budget as dirty null, and aborts the abandoned read", async () => {
    const reader = git();
    reader.worktreeDirty.mockImplementation(async (path: string, options: { signal: AbortSignal }) => {
      reader.signals.set(`status ${path}`, options.signal);
      return path === "/r/b" ? never<boolean>() : false;
    });
    const discovery = new CoalescingWorktreeDiscovery(reader, { statusBudgetMs: 30 });
    const started = Date.now();
    expect(await discovery.discover(["/r"], 64, new AbortController().signal)).toEqual([
      { state: "partial", truncated: false, worktrees: [{ ...fact("/r/main"), dirty: false }, { ...fact("/r/b"), dirty: null }] },
    ]);
    expect(Date.now() - started).toBeLessThan(2_000);
    // The slow read had no other caller, so it was aborted and left nothing in flight.
    expect(reader.signals.get("status /r/b")!.aborted).toBe(true);
    expect(discovery.statusesInFlight).toBe(0);

    // A budget already spent by the listing schedules no status read at all.
    const spent = git();
    const late = new CoalescingWorktreeDiscovery(spent, { statusBudgetMs: 0 });
    expect(await late.discover(["/r"], 64, new AbortController().signal)).toEqual([
      { state: "partial", truncated: false, worktrees: [{ ...fact("/r/main"), dirty: null }, { ...fact("/r/b"), dirty: null }] },
    ]);
    expect(spent.worktreeDirty).not.toHaveBeenCalled();
    // The default stays below the query deadline.
    expect(WORKTREE_DISCOVERY_LIMITS.statusBudgetMs).toBeLessThan(PROJECT_WORKTREES_TIMEOUT_MS);
  });

  it("reads the statuses of one budget of trees, starting after the named one, and refuses a name the listing lost", async () => {
    const reader = git(), signal = new AbortController().signal;
    reader.listTrees.mockResolvedValue(Array.from({ length: 5 }, (_, i) => fact(`/r/${i}`)));
    const discovery = new CoalescingWorktreeDiscovery(reader);
    const page = async (after?: string) => {
      const [found] = await discovery.discover(["/r"], 3, signal, { after });
      if (found.state === "unavailable") throw new Error("unavailable");
      return [found.worktrees.map(tree => tree.path), found.truncated];
    };
    expect(await page()).toEqual([["/r/0", "/r/1", "/r/2"], true]);
    expect(reader.worktreeDirty).toHaveBeenCalledTimes(3);
    expect(await page("/r/2")).toEqual([["/r/3", "/r/4"], false]);
    expect(await page("/r/4")).toEqual([[], false]);
    expect(reader.worktreeDirty).toHaveBeenCalledTimes(5);
    await expect(discovery.discover(["/r"], 3, signal, { after: "/r/gone" })).rejects.toMatchObject({ category: "conflict", reason: "resource_changed" });
    await expect(discovery.discover(["/r", "/s"], 3, signal, { after: "/r/0" })).rejects.toMatchObject({ category: "internal" });
  });

  it("shares one read of branch facts per repository, and answers null for a branch it does not know, a detached tree and a failed or slow read", async () => {
    const facts = { lastCommitAt: null, merged: false, mergedInto: "main", isDefaultBranch: true };
    const reader = { ...git(), branchFacts: vi.fn(async (_path: string, _options: { signal: AbortSignal }): Promise<ReadonlyMap<string, unknown>> => new Map([["main", facts]])) };
    reader.listTrees.mockResolvedValue([fact("/r/main"), { ...fact("/r/new"), branch: "new" }, { ...fact("/r/detached"), branch: null, detached: true }]);
    const discovery = new CoalescingWorktreeDiscovery(reader, { statusBudgetMs: 200 });
    const insights = async () => {
      const [found] = await discovery.discover(["/r"], 64, new AbortController().signal, { insights: true });
      if (found.state === "unavailable") throw new Error("unavailable");
      return [found.state, found.worktrees.map(tree => tree.insights)];
    };
    expect(await Promise.all([insights(), insights()])).toEqual([["complete", [facts, null, null]], ["complete", [facts, null, null]]]);
    expect(reader.branchFacts).toHaveBeenCalledTimes(1);
    // The listing survives every failure of the branch read, Git's capacity included.
    for (const error of [new Error("private"), new GitCommandCapacityError()]) {
      reader.branchFacts.mockRejectedValueOnce(error);
      expect(await insights()).toEqual(["complete", [null, null, null]]);
    }
    let abandoned: AbortSignal | undefined;
    reader.branchFacts.mockImplementationOnce((_path, { signal }) => { abandoned = signal; return never(); });
    expect(await insights()).toEqual(["complete", [null, null, null]]);
    expect(abandoned?.aborted).toBe(true);
    // Without `insights` no tree has the field and no branch is read.
    const [plain] = await discovery.discover(["/r"], 64, new AbortController().signal);
    expect(plain.state !== "unavailable" && plain.worktrees.some(tree => "insights" in tree)).toBe(false);
    expect(reader.branchFacts).toHaveBeenCalledTimes(4);
  });
});

describe("queryRelease (D2a)", () => {
  const options = (f: Fixture, commit: (value: object) => void, extra: object = {}) =>
    ({ eligible: () => true, connected: () => true, deadline: f.world.clock.now + 10_000, commit, ...extra });

  it("commits a query's value once inside its final admitted phase", async () => {
    const f = fixture(), commit = vi.fn();
    expect(await f.runner.queryRelease(f.worktrees, f.world.installation("api").context, { projectId: "project-b" }, options(f, commit))).toEqual({ status: "committed" });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commit.mock.calls[0][0]).toMatchObject({ projectId: "project-b" });
  });

  it("refuses reads and checks eligibility before any discovery", async () => {
    const f = fixture(), commit = vi.fn(), context = f.world.installation("api").context;
    expect(await f.runner.queryRelease(f.status, context, { projectId: "project-b" }, options(f, commit)))
      .toMatchObject({ status: "refused", error: { category: "internal", reason: "invalid_operation" } });
    expect(await f.runner.queryRelease(f.worktrees, context, { projectId: "project-b" }, options(f, commit, { eligible: () => false })))
      .toMatchObject({ status: "refused", error: { reason: "release_not_eligible" } });
    expect(f.git.listTrees).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("stages a value, then decides again before committing; revocation during staging commits nothing", async () => {
    const f = fixture(), commit = vi.fn(), reader: AuthenticationContext = f.agent("reader", "reader", "project-b");
    const staged = vi.fn(async () => { f.revoke("reader"); });
    expect(await f.runner.queryRelease(f.worktrees, reader, { projectId: "project-b" }, options(f, commit, { stage: staged }))).toEqual({ status: "refused", error: notFound.error });
    expect(staged).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    const ok = vi.fn();
    const kept = f.agent("kept", "reader", "project-b");
    expect(await f.runner.queryRelease(f.worktrees, kept, { projectId: "project-b" }, options(f, ok, { stage: async () => undefined }))).toEqual({ status: "committed" });
    expect(f.git.listTrees.mock.calls.filter(([path]) => path === "/code/beta")).toHaveLength(2);
  });
});

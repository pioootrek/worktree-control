// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import {
  mintOfflineContext, OperationRegistry, OperationRunner, SqliteResourceResolver, sqliteGrants,
  type AuthenticationContext, type CoordinationSessionRef, type RunResult,
} from "@/server/modules/operations";
import { A, createWorld, credentialSession, localOperatorSession, MemoryIdempotency, presented } from "@/server/modules/operations/operations-fixture";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { Worktree } from "@/shared/contracts";
import { CLAIM_INSTANT_MAX_MS } from "@/shared/contracts/claims";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { claimAuditActor, claimOperations, claimSlotResolution } from "./claims";
import { registrationHold } from "./runtime-lifecycle";

/**
 * D3-4a composition: the unmounted claim adapter (`./claims`) over a real
 * `SqliteStateStore` at the supported schema (60), the real
 * `SqliteResourceResolver` with the claim reader, the real grants reader, the
 * real runner and decision, and one manual clock shared by the runner, the
 * resolver and every store write. Grants go through the store's role
 * administration port. Credentials and their coordination session references
 * are the operations fixture's verifier (session IDs are UUIDs, as the store
 * requires); idempotency is the fixture's in-memory store. After every
 * refusal the complete claim state is compared with its state before the
 * call, not only the error: every column of the slot row and of the claim
 * audit rows of each registration the case touches, every slot row, the
 * floor, and every legacy reservation and provider-bound lease.
 */
const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const AT = "2026-11-13T00:00:00.000Z";
const FIXTURE_AUTHOR = { principalId: "fixture", authenticationMethod: "fixture" };
const MINUTE = 60_000, TTL = 1_800_000;
const iso = (time: number) => new Date(time).toISOString();
let ports = 6100;

type Input = Record<string, unknown>;
type Answer = RunResult<Record<string, unknown>>;
interface Principal { accountId: string; path: "provider_session" | "agent_token"; credentialId: string; session: CoordinationSessionRef; secret: string }

function worktree(path: string, prunable = false): Worktree {
  return { path, head: "0".repeat(40), shortHead: "0000000", branch: "main", detached: false, locked: false, prunable, dirty: false };
}

/** `slots` wraps the store's claim slot port the adapter writes through (a port fault), never the resolver's reads. */
function installation(options: {
  slots?: (port: ReturnType<SqliteStateStore["claimSlots"]>) => ReturnType<SqliteStateStore["claimSlots"]>;
  changed?: (registrationId: string) => unknown;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "claims-composition-")); roots.push(root);
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath);
  closers.push(() => store.close());
  const database = ownedFixtureDatabase(store);
  const world = createWorld();
  const clock = world.clock;

  // Git as the adapter sees it: one listing of the discovered worktrees of each repository, and a hook inside the wait.
  const trees = new Map<string, Worktree[]>();
  const hooks: { list?: () => void } = {};
  const git = {
    listTrees: async (repositoryPath: string, options: { signal: AbortSignal }) => {
      expect(options.signal).toBeInstanceOf(AbortSignal);
      hooks.list?.();
      return trees.get(repositoryPath) ?? [];
    },
  };

  const idempotency = new MemoryIdempotency();
  const resolver = new SqliteResourceResolver(store.projectDirectoryReader(), claimSlotResolution(store, () => clock.now));
  const runner = new OperationRunner({ ...world.runtime({ idempotency }), admission: store.admission, grants: sqliteGrants(store.accountGrantsReader()), resolver });
  const registry = new OperationRegistry();
  // The controller's one lifecycle coordination: every claim slot change holds the registration through its confirmation.
  const lifecycle = new ProjectLifecycle(store, { snapshot: () => ({ phase: "stopped", pid: null }) } as never, { now: () => clock.now });
  const wrap = options.slots;
  const adapterStore = wrap === undefined ? store : new Proxy(store, {
    get(target, key) {
      if (key === "claimSlots") return () => wrap(target.claimSlots());
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  const built = claimOperations(adapterStore, { git, hold: registrationHold(lifecycle), ...(options.changed ? { changed: options.changed } : {}) });
  const operations = {
    acquire: registry.register(built["claim.acquire"]), renew: registry.register(built["claim.renew"]),
    release: registry.register(built["claim.release"]), force: registry.register(built["claim.force_release"]),
  };

  const roles = store.roleAdministration();
  const role = (accountId: string, name: string, projectId: string, grant: boolean) => {
    const { revision } = roles.facts(accountId, projectId, name) as { revision: string };
    expect(roles.change({ accountId, projectId, role: name, grant, expectedRevision: revision, protectLastAdmin: false, at: AT, author: FIXTURE_AUTHOR }))
      .toMatchObject({ changed: true });
  };
  const project = (id: string) => store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
  const archive = (id: string) => store.saveKnowledgeProject({ id, name: id, status: "archived", revision: 2, createdAt: AT, updatedAt: AT }, "fixture");
  /** A registration under `parent`, as the mapping acts stamp it, with its discovered worktrees. */
  const registration = (name: string, parent: string) => {
    const repositoryPath = `/code/${name}`;
    const id = store.addProject({ name, repositoryPath, port: ports++, executable: "node", args: [] }).id;
    database.transaction(() => {
      database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
      database.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
    })();
    const main = `${repositoryPath}/.worktrees/main`;
    trees.set(repositoryPath, [worktree(main), worktree(`${repositoryPath}/.worktrees/broken`, true)]);
    return { id, main, broken: `${repositoryPath}/.worktrees/broken` };
  };

  let credentials = 0;
  const human = (accountId: string): Principal => {
    store.humanAccounts().createHumanPrincipal({ id: accountId, kind: "human", status: "active" }, "fixture");
    const credentialId = `provider-${++credentials}`, secret = `cookie-${credentials}`;
    const session = credentialSession(randomUUID(), "provider_session", credentialId);
    world.verifier.register(secret, "provider_session", credentialId, { kind: "human", accountId: A(accountId) }, { evidence: { authenticatedAt: clock.now - 1_000 }, session });
    return { accountId, path: "provider_session", credentialId, session, secret };
  };
  const agent = (accountId: string): Principal => {
    store.saveRemotePrincipal({ id: accountId, kind: "agent", status: "active" }, "fixture");
    const credentialId = randomUUID(), secret = `token-${++credentials}`;
    const session = credentialSession(randomUUID(), "agent_token", credentialId);
    world.verifier.register(secret, "agent_token", credentialId, { kind: "agent", accountId: A(accountId) }, { session });
    return { accountId, path: "agent_token", credentialId, session, secret };
  };
  /**
   * A context of `principal`'s own credential presenting `session` (its own by
   * default, `null` for none). The fixture verifier holds one current session
   * per credential, so a context is used only while its session is current.
   */
  const as = (principal: Principal, session: CoordinationSessionRef | null = principal.session, listener: "api" | "mcp" | "worker" = "api"): AuthenticationContext => {
    world.verifier.update(principal.path, principal.credentialId, current => ({ ...current, coordinationSession: session }));
    return principal.path === "provider_session"
      ? world.boundary("better-auth", "api").mint(presented({ providerSession: { secret: principal.secret }, browserHeaders: true }))
      : world.boundary("better-auth", listener).mint(presented({ bearers: [{ class: "agent_token", secret: principal.secret }] }));
  };
  const run = (operation: keyof typeof operations, context: AuthenticationContext, input: Input, key?: string): Promise<Answer> =>
    runner.run(operations[operation] as never, context, input, key === undefined ? {} : { idempotencyKey: key }) as Promise<Answer>;

  /** The stored slot of a registration: revision, claim ID, expiry and holder session; undefined without a row. */
  const slotRow = (registrationId: string) => database.prepare(
    "SELECT revision,claim_id,expires_at,holder_session_id FROM registration_claim_slots WHERE registration_id=?",
  ).get(registrationId) as { revision: number; claim_id: string | null; expires_at: number | null; holder_session_id: string | null } | undefined;
  /** The claim audit rows of a registration, in order. */
  const audit = (registrationId: string) => database.prepare(
    "SELECT event_type,actor FROM audit_events WHERE project_id=? AND event_type LIKE 'claim.%' ORDER BY rowid",
  ).all(registrationId) as Array<{ event_type: string; actor: string }>;
  /**
   * The complete claim state: for each of `registrations`, every column of its
   * slot row and of its claim audit rows (type, actor, details, time); then
   * every slot row, the floor, every claim audit row, every legacy
   * reservation and every provider-bound lease of the installation.
   */
  const claimState = (registrations: readonly string[]) => ({
    touched: registrations.map(id => ({
      id,
      slot: database.prepare("SELECT * FROM registration_claim_slots WHERE registration_id=?").get(id) ?? null,
      audit: database.prepare("SELECT * FROM audit_events WHERE project_id=? AND event_type LIKE 'claim.%' ORDER BY id").all(id),
    })),
    slots: database.prepare("SELECT * FROM registration_claim_slots ORDER BY registration_id").all(),
    floor: database.prepare("SELECT * FROM registration_claim_floor").all(),
    audit: database.prepare("SELECT * FROM audit_events WHERE event_type LIKE 'claim.%' ORDER BY id").all(),
    reservations: database.prepare("SELECT * FROM reservations ORDER BY id").all(),
    leases: database.prepare("SELECT * FROM human_runtime_leases ORDER BY reservation_id").all(),
  });
  /** Runs `body` and expects no part of {@link claimState} to change, for `registrations` and for the whole installation. */
  const writesNothing = async <T>(registrations: readonly string[], body: () => Promise<T>): Promise<T> => {
    expect(registrations.length).toBeGreaterThan(0);
    const before = claimState(registrations);
    const result = await body();
    expect(claimState(registrations)).toEqual(before);
    return result;
  };

  project("project-a"); project("project-b");
  const regA = registration("alpha", "project-a"), regA2 = registration("alpha-two", "project-a"), regB = registration("beta", "project-b");
  const alice = human("alice"), maria = human("maria"), carol = human("carol");
  const robot = agent("robot"), rover = agent("rover");
  role("alice", "operator", "project-a", true); role("maria", "maintainer", "project-a", true); role("carol", "operator", "project-a", true);
  role("robot", "operator", "project-a", true); role("rover", "operator", "project-a", true); role("maria", "maintainer", "project-b", true);
  return { store, database, world, clock, trees, hooks, idempotency, resolver, runner, registry, operations, role, archive, registration, lifecycle,
    regA, regA2, regB, alice, maria, carol, robot, rover, human, agent, as, run, slotRow, audit, claimState, writesNothing };
}
type Installation = ReturnType<typeof installation>;

const refusal = (category: string, reason: string, effect: string | null = "not_started") => ({ ok: false, error: expect.objectContaining({ category, reason, effect }) });
const MASKED = refusal("not_found", "resource_not_found");
const HELD = refusal("claim_held", "claim_held_by_another_session");
const CONFLICT = refusal("conflict", "idempotency_conflict");
const CHANGED = refusal("conflict", "resource_changed");
const NOT_REGISTERED = refusal("not_found", "operation_not_registered");

function valueOf(answer: Answer): Record<string, unknown> {
  if (!answer.ok) throw new Error(`refused: ${JSON.stringify(answer.error)}`);
  return answer.value;
}

/** Acquires `registration`'s main worktree for `context` and returns the claim ID. */
async function acquire(world: Installation, context: AuthenticationContext, registration = world.regA, extra: Input = {}, key?: string): Promise<string> {
  return valueOf(await world.run("acquire", context, { registrationId: registration.id, worktreePath: registration.main, ...extra }, key)).claimId as string;
}

describe("claim adapter mapping", () => {
  it("names the acting principal for the audit, never a credential, and refuses anything else", () => {
    expect(claimAuditActor({ kind: "account", accountId: A("alice") })).toBe("account:alice");
    expect(claimAuditActor({ kind: "installation" })).toBe("installation");
    expect(claimAuditActor({ kind: "operator" })).toBe("operator");
    for (const bad of [{ kind: "account", accountId: "" }, { kind: "account" }, { kind: "session" }, null]) {
      let thrown: unknown;
      try { claimAuditActor(bad as never); } catch (error) { thrown = error; }
      expect(thrown, JSON.stringify(bad)).toMatchObject({ category: "internal", reason: "invalid_audit_actor" });
    }
  });
});

describe("claims over the real store", () => {
  it("acquires, renews without shortening or a new version, releases, and reacquires at the next version", async () => {
    const world = installation();
    const { alice, regA } = world;
    const answer = await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main });
    const claimId = valueOf(answer).claimId as string;
    expect(valueOf(answer)).toEqual({ registrationId: regA.id, claimId, worktreePath: regA.main, expiresAt: iso(world.clock.now + TTL) });
    const first = world.slotRow(regA.id)!;
    expect(first).toEqual({ revision: first.revision, claim_id: claimId, expires_at: world.clock.now + TTL, holder_session_id: alice.session.id });
    expect(first.revision).toBeGreaterThanOrEqual(1);
    const start = world.clock.now;
    world.clock.now = start + 10_000;
    expect(valueOf(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId, ttlSeconds: 60 }))).toMatchObject({ expiresAt: iso(start + TTL) });
    expect(world.slotRow(regA.id)).toEqual(first);
    world.clock.now = start + 20 * MINUTE;
    expect(valueOf(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId }))).toMatchObject({ expiresAt: iso(start + 20 * MINUTE + TTL) });
    expect(world.slotRow(regA.id)).toEqual({ ...first, expires_at: start + 20 * MINUTE + TTL });
    expect(valueOf(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }))).toEqual({ registrationId: regA.id, claimId, released: true });
    expect(world.slotRow(regA.id)).toEqual({ revision: first.revision + 1, claim_id: null, expires_at: null, holder_session_id: null });
    const next = await acquire(world, world.as(alice));
    expect(world.slotRow(regA.id)).toMatchObject({ revision: first.revision + 2, claim_id: next });
    expect(world.audit(regA.id)).toEqual([
      { event_type: "claim.acquired", actor: `coordination-session:${alice.session.id}` },
      { event_type: "claim.released", actor: "account:alice" },
      { event_type: "claim.acquired", actor: `coordination-session:${alice.session.id}` },
    ]);
  });

  it("holds the exact expiry boundary: live one millisecond before, gone at it, and collected by a successor", async () => {
    const world = installation();
    const { alice, carol, regA } = world;
    const claimId = await acquire(world, world.as(alice), regA, { ttlSeconds: 60 });
    const acquiredAt = world.clock.now, expiry = acquiredAt + MINUTE;
    const first = world.slotRow(regA.id)!;
    world.clock.now = expiry - 1;
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(carol), { registrationId: regA.id, worktreePath: regA.main })).toMatchObject(HELD);
    });
    world.clock.now = expiry;
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(MASKED);
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(MASKED);
      expect(await world.run("force", world.as(world.maria), { registrationId: regA.id, claimId })).toMatchObject(MASKED);
    });
    // The successor collects the elapsed claim (audited as an expiry) and takes the version above it.
    const successor = await acquire(world, world.as(carol));
    expect(world.slotRow(regA.id)).toEqual({ revision: first.revision + 2, claim_id: successor, expires_at: expiry + TTL, holder_session_id: carol.session.id });
    expect(world.audit(regA.id).map(row => row.event_type)).toEqual(["claim.acquired", "claim.expired", "claim.acquired"]);
  });

  it("still renews and releases one millisecond before expiry", async () => {
    const world = installation();
    const { alice, regA, regA2 } = world;
    const renewed = await acquire(world, world.as(alice), regA, { ttlSeconds: 60 });
    const released = await acquire(world, world.as(alice), regA2, { ttlSeconds: 60 });
    world.clock.now += MINUTE - 1;
    expect(valueOf(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId: renewed, ttlSeconds: 60 })))
      .toMatchObject({ expiresAt: iso(world.clock.now + MINUTE) });
    expect(await world.run("release", world.as(alice), { registrationId: regA2.id, claimId: released })).toMatchObject({ ok: true });
    expect(world.slotRow(regA2.id)).toMatchObject({ claim_id: null });
  });

  it("never lets a second session of the same principal and credential act on the claim or receive its receipts", async () => {
    const world = installation();
    const { alice, carol, regA } = world;
    const input = { registrationId: regA.id, worktreePath: regA.main };
    const claimId = valueOf(await world.run("acquire", world.as(alice), input, "k-acquire")).claimId as string;
    expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId }, "k-renew")).toMatchObject({ ok: true });
    const second = credentialSession(randomUUID(), "provider_session", alice.credentialId);
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("renew", world.as(alice, second), { registrationId: regA.id, claimId })).toMatchObject(HELD);
      expect(await world.run("release", world.as(alice, second), { registrationId: regA.id, claimId })).toMatchObject(HELD);
      expect(await world.run("acquire", world.as(alice, second), input)).toMatchObject(HELD);
      // While the claim is live: the acquisition record is decided on its own commit point (an empty slot), then its
      // session-bound fingerprint refuses; the renewal has no transition and is decided on the current claim first.
      expect(await world.run("acquire", world.as(alice, second), input, "k-acquire")).toMatchObject(CONFLICT);
      expect(await world.run("renew", world.as(alice, second), { registrationId: regA.id, claimId }, "k-renew")).toMatchObject(HELD);
    });
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toMatchObject({ ok: true });
    // Once the slot is empty.
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice, second), input, "k-acquire")).toMatchObject(CONFLICT);
      expect(await world.run("renew", world.as(alice, second), { registrationId: regA.id, claimId }, "k-renew")).toMatchObject(MASKED);
      expect(await world.run("release", world.as(alice, second), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(HELD);
    });
    // Once a successor holds it.
    const successor = await acquire(world, world.as(carol));
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice, second), input, "k-acquire")).toMatchObject(CONFLICT);
      expect(await world.run("release", world.as(alice, second), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(HELD);
    });
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: successor, holder_session_id: carol.session.id });
  });

  it("does not adopt a claim for a session that differs only in its generation or in one binding fact", async () => {
    const world = installation();
    const { alice, regA } = world;
    const claimId = await acquire(world, world.as(alice));
    const later = credentialSession(alice.session.id, "provider_session", alice.credentialId, { generation: 2 });
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("renew", world.as(alice, later), { registrationId: regA.id, claimId })).toMatchObject(HELD);
      expect(await world.run("release", world.as(alice, later), { registrationId: regA.id, claimId })).toMatchObject(HELD);
      expect(await world.run("acquire", world.as(alice, later), { registrationId: regA.id, worktreePath: regA.main })).toMatchObject(HELD);
    });
    // A stored holder under Alice's session ID with one other binding fact is another session's claim.
    for (const holder of [
      credentialSession(alice.session.id, "provider_session", alice.credentialId, { credentialGeneration: 2 }),
      credentialSession(alice.session.id, "provider_session", "provider-other"),
      localOperatorSession(alice.session.id),
    ]) {
      const fresh = installation();
      const stored = randomUUID();
      expect(fresh.store.claimSlots().acquire({ registrationId: fresh.regA.id, claimId: stored, worktreePath: fresh.regA.main, reason: null, holder, ttlMs: TTL, now: fresh.clock.now }))
        .toMatchObject({ outcome: "acquired" });
      const caller = fresh.as(fresh.alice, credentialSession(alice.session.id, "provider_session", fresh.alice.credentialId));
      // The fresh installation's Alice has her own credential ID; the stored holder names Alice's session ID with another binding.
      await fresh.writesNothing([fresh.regA.id], async () => {
        expect(await fresh.run("renew", caller, { registrationId: fresh.regA.id, claimId: stored }), JSON.stringify(holder)).toMatchObject(HELD);
        expect(await fresh.run("release", caller, { registrationId: fresh.regA.id, claimId: stored })).toMatchObject(HELD);
        expect(await fresh.run("acquire", caller, { registrationId: fresh.regA.id, worktreePath: fresh.regA.main })).toMatchObject(HELD);
      });
    }
  });

  it("answers not found for a sibling registration's claim ID, both visible, and writes nothing", async () => {
    const world = installation();
    const { alice, maria, regA, regA2, regB } = world;
    const claimId = await acquire(world, world.as(alice));
    await world.writesNothing([regA.id, regA2.id, regB.id], async () => {
      expect(await world.run("renew", world.as(alice), { registrationId: regA2.id, claimId })).toMatchObject(MASKED);
      expect(await world.run("release", world.as(alice), { registrationId: regA2.id, claimId })).toMatchObject(MASKED);
      expect(await world.run("force", world.as(maria), { registrationId: regA2.id, claimId })).toMatchObject(MASKED);
      expect(await world.run("force", world.as(maria), { registrationId: regB.id, claimId })).toMatchObject(MASKED);
    });
  });

  it("replays a release receipt while the slot is empty and answers resource_changed to both replays once a successor holds it", async () => {
    const world = installation();
    const { alice, carol, regA } = world;
    const input = { registrationId: regA.id, worktreePath: regA.main };
    const first = await world.run("acquire", world.as(alice), input, "k-acquire");
    const claimId = valueOf(first).claimId as string;
    const released = await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release");
    expect(released).toMatchObject({ ok: true });
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toEqual({ ...released, replayed: true });
    const successor = await acquire(world, world.as(carol));
    const held = world.slotRow(regA.id);
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(CHANGED);
      expect(await world.run("acquire", world.as(alice), input, "k-acquire")).toMatchObject(CHANGED);
    });
    expect(world.slotRow(regA.id)).toEqual(held);
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: successor });
  });

  it("refuses both replays once an ordinary successor acquired and released the same registration, though the slot is empty again", async () => {
    const world = installation();
    const { alice, carol, regA } = world;
    const input = { registrationId: regA.id, worktreePath: regA.main };
    const claimId = valueOf(await world.run("acquire", world.as(alice), input, "k-acquire")).claimId as string;
    const released = await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release");
    expect(valueOf(released)).toEqual({ registrationId: regA.id, claimId, released: true });
    const confirmed = world.slotRow(regA.id)!;
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toEqual({ ...released, replayed: true });
    // An ordinary successor on the same registration: acquires and releases, leaving an empty slot at a later version.
    const successor = await acquire(world, world.as(carol));
    expect(await world.run("release", world.as(carol), { registrationId: regA.id, claimId: successor })).toMatchObject({ ok: true });
    const empty = world.slotRow(regA.id)!;
    expect(empty).toEqual({ revision: confirmed.revision + 2, claim_id: null, expires_at: null, holder_session_id: null });
    // The receipt replays only against the confirmed empty version, not against any empty slot.
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(CHANGED);
      expect(await world.run("acquire", world.as(alice), input, "k-acquire")).toMatchObject(CHANGED);
    });
  });

  it("keeps a claim expiring at the last instant of the claim time domain readable, renewable and releasable before it, and refuses an expiry past it", async () => {
    const LAST = CLAIM_INSTANT_MAX_MS;
    const world = installation();
    const { alice, maria, regA, regA2, regB } = world;
    // Acquired with the maximum TTL at LAST - TTL: both claims expire exactly at the last instant.
    world.clock.now = LAST - TTL;
    const receipt = valueOf(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main }));
    expect(receipt).toMatchObject({ expiresAt: "9999-12-31T23:59:59.999Z" });
    const held = receipt.claimId as string;
    const forced = await acquire(world, world.as(alice), regA2);
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: held, expires_at: LAST });
    expect(world.slotRow(regA2.id)).toMatchObject({ claim_id: forced, expires_at: LAST });
    // A renewal that keeps the expiry within the domain succeeds and keeps it at the last instant.
    world.clock.now = LAST - TTL + 10_000;
    expect(valueOf(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId: held, ttlSeconds: 30 })))
      .toEqual({ registrationId: regA.id, claimId: held, worktreePath: regA.main, expiresAt: "9999-12-31T23:59:59.999Z" });
    // One millisecond before it: the real port still reads both claims live.
    world.clock.now = LAST - 1;
    expect(world.store.claimSlots().readSlot(regA.id, LAST - 1)).toMatchObject({ claim: { claimId: held, expiresAt: LAST } });
    expect(world.store.claimSlots().readClaim(forced, LAST - 1)).toMatchObject({ claimId: forced, expiresAt: LAST });
    // A renewal or an acquisition whose new expiry would pass the last instant is refused before the commit point.
    await world.writesNothing([regA.id, regB.id], async () => {
      expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId: held, ttlSeconds: 30 })).toMatchObject(refusal("internal", "invalid_clock"));
      expect(await world.run("acquire", world.as(maria), { registrationId: regB.id, worktreePath: regB.main, ttlSeconds: 30 })).toMatchObject(refusal("internal", "invalid_clock"));
    });
    expect(world.slotRow(regB.id)).toBeUndefined();
    // Both releases still work one millisecond before it.
    expect(valueOf(await world.run("release", world.as(alice), { registrationId: regA.id, claimId: held }))).toEqual({ registrationId: regA.id, claimId: held, released: true });
    expect(valueOf(await world.run("force", world.as(maria), { registrationId: regA2.id, claimId: forced }))).toEqual({ registrationId: regA2.id, claimId: forced, released: true });
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: null });
    expect(world.slotRow(regA2.id)).toMatchObject({ claim_id: null });
    // At the last instant itself a fresh acquisition's expiry passes it too: refused, nothing written.
    world.clock.now = LAST;
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main, ttlSeconds: 30 })).toMatchObject(refusal("internal", "invalid_clock"));
    });
  });

  // Better-auth mode, as every context of this installation: the human-account rule. In open and token mode the installation
  // actor on the API may force a release too (dispositions decision 47); claims.test.ts pins that table.
  it("in better-auth mode lets only a human account with runtime:administer force a release, on the API listener, recorded for audit", async () => {
    const world = installation();
    const { alice, carol, maria, robot, regA } = world;
    const claimId = await acquire(world, world.as(alice));
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("force", world.as(robot), { registrationId: regA.id, claimId })).toMatchObject(refusal("forbidden", "human_only"));
      expect(await world.run("force", world.as(carol), { registrationId: regA.id, claimId })).toMatchObject(refusal("forbidden", "permission_denied"));
      for (const context of [world.as(robot, robot.session, "mcp"), world.as(world.rover, world.rover.session, "worker"), mintOfflineContext({ mode: "better-auth", lockHeld: () => true })]) {
        expect(await world.run("force", context, { registrationId: regA.id, claimId })).toMatchObject(NOT_REGISTERED);
      }
    });
    expect(await world.run("force", world.as(maria), { registrationId: regA.id, claimId })).toEqual({ ok: true, replayed: false, value: { registrationId: regA.id, claimId, released: true } });
    expect(world.audit(regA.id).at(-1)).toEqual({ event_type: "claim.force_released", actor: "account:maria" });
    // A stale claim ID releases nothing, whatever holds the slot now.
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("force", world.as(maria), { registrationId: regA.id, claimId })).toMatchObject(MASKED);
    });
    const current = await acquire(world, world.as(carol));
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("force", world.as(maria), { registrationId: regA.id, claimId })).toMatchObject(MASKED);
    });
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: current });
  });

  it("refuses acquire, renew and release without a coordination session, before any write", async () => {
    const world = installation();
    const { alice, regA } = world;
    const claimId = await acquire(world, world.as(alice));
    // The refused acquisition names regA2; renew and release name regA's live claim.
    await world.writesNothing([regA.id, world.regA2.id], async () => {
      const bare = world.as(alice, null);
      for (const [operation, input] of [
        ["acquire", { registrationId: world.regA2.id, worktreePath: world.regA2.main }], ["renew", { registrationId: regA.id, claimId }], ["release", { registrationId: regA.id, claimId }],
      ] as const) {
        expect(await world.run(operation, bare, input), operation).toMatchObject(refusal("unauthenticated", "coordination_session_required"));
      }
    });
  });

  it("refuses a grant revoked while the acquisition waits for Git, and writes nothing", async () => {
    const world = installation();
    const { alice, regA } = world;
    world.hooks.list = () => { world.hooks.list = undefined; world.role("alice", "operator", "project-a", false); };
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main })).toMatchObject(MASKED);
    });
    expect(world.slotRow(regA.id)).toBeUndefined();
  });

  it("refuses a worktree that is not a discovered, usable worktree of the registration", async () => {
    const world = installation();
    const { alice, regA, regA2 } = world;
    await world.writesNothing([regA.id], async () => {
      for (const worktreePath of [regA.broken, `${regA.main}-missing`, regA2.main]) {
        expect(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath }), worktreePath).toMatchObject(refusal("conflict", "worktree_unavailable"));
      }
    });
  });

  it("refuses acquire and renew under an archived parent and still releases", async () => {
    const world = installation();
    const { alice, regA, regA2 } = world;
    const claimId = await acquire(world, world.as(alice));
    world.archive("project-a");
    await world.writesNothing([regA.id, regA2.id], async () => {
      expect(await world.run("acquire", world.as(alice), { registrationId: regA2.id, worktreePath: regA2.main })).toMatchObject(refusal("conflict", "project_archived"));
      expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(refusal("conflict", "project_archived"));
    });
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: null });
  });

  it("refuses every retired legacy issuer with nothing written, and a session acquisition succeeds (cutover)", async () => {
    const world = installation();
    const { alice, regA, store } = world;
    // The three legacy writers of the cutover: the human lock, the agent lease and the provider-bound human runtime lease.
    // Rows a pre-upgrade database still holds are the store's cutover migration's, covered with the store.
    const authority = {
      principalId: "alice", sessionKey: "1".repeat(64), evidenceKey: "2".repeat(64), generation: 1,
      deadline: new Date(Date.now() + 86_400_000).toISOString(), membershipRevision: 1, permissions: ["projects:read"] as const,
    };
    const issuers: Array<{ name: string; issue: () => unknown }> = [
      { name: "human-lock", issue: () => store.acquireReservation({ projectId: regA.id, worktreePath: regA.main, kind: "human", owner: "legacy-human" }) },
      { name: "agent-lease", issue: () => store.acquireReservation({ projectId: regA.id, worktreePath: regA.main, kind: "agent", owner: "legacy-agent", ttlSeconds: 60,
        maximumLifetimeSeconds: 120, leaseTokenHash: "b".repeat(64), idempotencyKey: "legacy-key" }) },
      { name: "provider-bound-lease", issue: () => store.humanRuntime().claim(authority,
        { projectId: regA.id, worktreePath: regA.main, reason: "fixture", key: "provider-key", fingerprint: "3".repeat(64), ttlSeconds: 600 }) },
    ];
    for (const { name, issue } of issuers) {
      await world.writesNothing([regA.id], async () => { expect(issue, name).toThrow(); });
    }
    const claimId = await acquire(world, world.as(alice), regA, {}, "k-after-cutover");
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: claimId, holder_session_id: alice.session.id });
    // With a live session claim every retired issuer still refuses and the claim stays as it was.
    for (const { name, issue } of issuers) {
      await world.writesNothing([regA.id], async () => { expect(issue, name).toThrow(); });
    }
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: claimId });
  });

  it("refuses a resolution whose clock runs backward before any effect, never as a success or an absence, and writes nothing", async () => {
    const world = installation();
    const { alice, regA } = world;
    const start = world.clock.now;
    const old = await acquire(world, world.as(alice));
    world.clock.now = start + 10;
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId: old })).toMatchObject({ ok: true });
    world.clock.now = start + 5;
    // The resolver's slot read fails closed on the reversed clock: the runner refuses before the preparation's verdict and the write.
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main }, "k-reversed"))
        .toMatchObject(refusal("internal", "claim_slot_read_failed"));
    });
    expect(world.idempotency.states()).toEqual([]);
    world.clock.now = start + 20;
    const claimId = await acquire(world, world.as(alice));
    world.clock.now = start + 15;
    await world.writesNothing([regA.id], async () => {
      // `resolveAll` reports the first failing slot in code-unit order of the slot names: `claim` sorts before `slot`,
      // so the claim instance's read is the reported failure (acquire's `registration` resolves and its `slot` fails).
      expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(refusal("internal", "claim_read_failed"));
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(refusal("internal", "claim_read_failed"));
    });
    world.clock.now = start + 25;
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: claimId });
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
  });

  it("fails a write whose store answers a clock reversal past the commit point as an unknown outcome, never a success, and writes nothing", async () => {
    let fault: "acquire" | "renew" | null = null;
    const world = installation({
      slots: port => ({
        ...port,
        acquire: input => fault === "acquire" ? { outcome: "clock_reversal" } : port.acquire(input),
        renew: input => fault === "renew" ? { outcome: "clock_reversal" } : port.renew(input),
      }),
    });
    const { alice, regA } = world;
    fault = "acquire";
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main })).toMatchObject(refusal("outcome_unknown", "claim_clock_reversal", "unknown"));
    });
    fault = null;
    const claimId = await acquire(world, world.as(alice));
    fault = "renew";
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(refusal("outcome_unknown", "claim_clock_reversal", "unknown"));
    });
  });

  it("releases the registration's lifecycle hold after every claim mutation, refused ones included", async () => {
    const world = installation();
    const { alice, carol, regA, lifecycle } = world;
    const free = () => { const lease = lifecycle.tryAcquireRegistration(regA.id); expect(lease).not.toBeNull(); lease!.release(); };
    const claimId = await acquire(world, world.as(alice));
    free();
    expect(await world.run("acquire", world.as(carol), { registrationId: regA.id, worktreePath: regA.main })).toMatchObject(HELD);
    free();
    expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
    free();
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
    free();
  });

  it("publishes the registration once after each fresh successful write, never for a refusal, a replay or a clock reversal", async () => {
    const published: string[] = [];
    let fault = false;
    const world = installation({
      changed: id => { published.push(id); },
      slots: port => ({ ...port, renew: input => fault ? { outcome: "clock_reversal" } : port.renew(input) }),
    });
    const { alice, carol, maria, regA } = world;
    const claimId = await acquire(world, world.as(alice), regA, {}, "acquire-once");
    expect(published).toEqual([regA.id]);
    // A replay under the same key never reaches the store, a refusal writes nothing: neither publishes.
    expect(await world.run("acquire", world.as(alice), { registrationId: regA.id, worktreePath: regA.main }, "acquire-once")).toMatchObject({ ok: true, replayed: true });
    expect(await world.run("acquire", world.as(carol), { registrationId: regA.id, worktreePath: regA.main })).toMatchObject(HELD);
    expect(published).toEqual([regA.id]);
    world.clock.now += 20 * MINUTE;
    expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
    expect(published).toEqual([regA.id, regA.id]);
    fault = true;
    expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(refusal("outcome_unknown", "claim_clock_reversal", "unknown"));
    fault = false;
    expect(published).toEqual([regA.id, regA.id]);
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
    expect(published).toEqual([regA.id, regA.id, regA.id]);
    const forced = await acquire(world, world.as(carol));
    expect(await world.run("force", world.as(maria), { registrationId: regA.id, claimId: forced })).toMatchObject({ ok: true });
    expect(published).toEqual([regA.id, regA.id, regA.id, regA.id, regA.id]);
  });

  it("never lets a failing or rejecting change notification decide a claim write", async () => {
    for (const changed of [() => { throw new Error("listener failed"); }, () => Promise.reject(new Error("listener rejected"))]) {
      const world = installation({ changed });
      const { alice, regA } = world;
      const claimId = await acquire(world, world.as(alice));
      expect(world.slotRow(regA.id)).toMatchObject({ claim_id: claimId });
      expect(await world.run("renew", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true });
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject({ ok: true, value: { released: true } });
      expect(world.slotRow(regA.id)).toMatchObject({ claim_id: null });
    }
  });

  it("keeps two sibling registrations independent", async () => {
    const world = installation();
    const { alice, carol, regA, regA2 } = world;
    const first = await acquire(world, world.as(alice), regA);
    const second = await acquire(world, world.as(carol), regA2);
    expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId: first })).toMatchObject({ ok: true });
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: null });
    expect(world.slotRow(regA2.id)).toMatchObject({ claim_id: second, holder_session_id: carol.session.id });
  });

  it("never lets a retained receipt of a removed registration match the slot of a registration re-created under the same ID", async () => {
    const world = installation();
    const { alice, regA } = world;
    const input = { registrationId: regA.id, worktreePath: regA.main };
    const claimId = valueOf(await world.run("acquire", world.as(alice), input, "k-acquire")).claimId as string;
    expect(valueOf(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release"))).toEqual({ registrationId: regA.id, claimId, released: true });
    const shown = world.slotRow(regA.id)!.revision;
    world.store.removeProject(regA.id, "fixture");
    expect(world.slotRow(regA.id)).toBeUndefined();
    // The registration is gone. The acquisition's record names it outside its declared slots, so its replay is masked;
    // the release's record declares both of its slots, so its replay resolves them as missing and refuses their change.
    await world.writesNothing([regA.id, world.regA2.id], async () => {
      expect(await world.run("acquire", world.as(alice), input, "k-acquire")).toMatchObject(MASKED);
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(CHANGED);
    });
    // Re-created under the same ID through the store's own attachment, with the same discovered worktree.
    world.trees.set("/code/alpha-again", [worktree(regA.main)]);
    world.store.projectCreationWriter().attach("project-a", {
      id: regA.id, name: "alpha-again", repositoryPath: "/code/alpha-again", selectedWorktreePath: regA.main, port: ports++,
      launchPreset: "node", godotWeb: null, executable: "node", args: [],
    }, "fixture", AT);
    expect(world.slotRow(regA.id)).toBeUndefined();
    const again = await acquire(world, world.as(alice), regA, {}, "k-again");
    expect(again).not.toBe(claimId);
    // The re-created slot starts above every version the removed one showed, so no retained receipt can match it.
    expect(world.slotRow(regA.id)).toMatchObject({ claim_id: again, holder_session_id: alice.session.id });
    expect(world.slotRow(regA.id)!.revision).toBeGreaterThan(shown);
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("acquire", world.as(alice), input, "k-acquire")).toMatchObject(CHANGED);
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(CHANGED);
      // The removed registration's claim ID names nothing in the re-created slot.
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId })).toMatchObject(MASKED);
    });
    expect(valueOf(await world.run("release", world.as(alice), { registrationId: regA.id, claimId: again }))).toEqual({ registrationId: regA.id, claimId: again, released: true });
    await world.writesNothing([regA.id], async () => {
      expect(await world.run("release", world.as(alice), { registrationId: regA.id, claimId }, "k-release")).toMatchObject(CHANGED);
    });
  });
});

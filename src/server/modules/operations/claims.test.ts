import { describe, expect, it } from "vitest";
import { CLAIM_INSTANT_MAX_MS, CLAIM_WORKTREE_PATH_MAX_LENGTH, type ClaimOperationId } from "@/shared/contracts/claims";
import type { ProjectId } from "@/shared/contracts/operations";
import { SqliteResourceResolver, type ClaimSlotReader, type ProjectDirectoryReader } from "./adapters/sqlite-resolver";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { claimInstanceRef, claimSlotRef } from "./claim-address";
import {
  createClaimOperations,
  type ClaimAcquireRequest, type ClaimForceReleaseRequest, type ClaimPorts, type ClaimReleaseRequest, type ClaimRenewRequest,
} from "./claims";
import { sameSession, type CoordinationSessionRef } from "./coordination-binding";
import { OperationError } from "./errors";
import { grantAllowed } from "./grants";
import { OperationRegistry } from "./operation";
import { createWorld, credentialSession, localOperatorSession, MemoryIdempotency, P, presented } from "./operations-fixture";
import type { StoredPrincipal } from "./requirements";
import { OperationRunner, type RunResult } from "./runner";

/**
 * D3-4a: the four claim definitions through the real runner and decision,
 * over the SQLite resolver with in-memory readers, an in-memory claim slot
 * store that keeps the versions of lead decision L3, the fixture's verifier,
 * grants and idempotency store. Every refusal also shows that no store write
 * happened. Negative controls 1 to 10 of the contract review (section E, as
 * amended by the lead decisions) are named where they are exercised.
 */
const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const PROJECT_A = P("project-a"), PROJECT_B = P("project-b");
const REG = "reg-a1", SIBLING = "reg-a2", OTHER = "reg-b1", LOOSE = "reg-loose";
const PATH = "/repo/a/.worktrees/one", PATH_TWO = "/repo/a/.worktrees/two", SIBLING_PATH = "/repo/a2", OTHER_PATH = "/repo/b", LOOSE_PATH = "/repo/loose";
const UNKNOWN_CLAIM = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const MINUTE = 60_000;
const iso = (time: number) => new Date(time).toISOString();

interface Claim { claimId: string; worktreePath: string; expiresAt: number; holder: CoordinationSessionRef; reason: string | null }
interface Row { revision: number; claim: Claim | null }

/** The project directory: registrations with their parents, and project statuses. */
class Directory implements ProjectDirectoryReader {
  readonly parents = new Map<string, ProjectId | null>([[REG, PROJECT_A], [SIBLING, PROJECT_A], [OTHER, PROJECT_B], [LOOSE, null]]);
  readonly statuses = new Map<string, "active" | "archived">([[PROJECT_A, "active"], [PROJECT_B, "active"]]);
  reads = 0;
  registration(id: string) {
    this.reads++;
    return this.parents.has(id) ? { id, projectId: this.parents.get(id) ?? null, incarnation: 1, mappingVersion: 5 } : null;
  }
  project(id: string) { return this.statuses.has(id) ? { id, status: this.statuses.get(id) } : null; }
  projects() { return [...this.statuses].map(([id, status]) => ({ id, status })); }
}

/**
 * The claim slot store as decision L3 versions it: one row per registration,
 * created by the first acquisition; a live revision `r`, read at or after its
 * expiry as `r + 1`; release, force release and the collection of an elapsed
 * claim store `r + 1`; the next acquisition takes the revision above. Writes
 * repeat the holder, claim ID and liveness checks of the compare-and-set.
 */
class MemoryClaimStore implements ClaimSlotReader {
  readonly rows = new Map<string, Row>();
  /** Every write call, in order, whatever it answered. */
  readonly writes: string[] = [];
  readonly audit: { action: string; registrationId: string; claimId: string; by: StoredPrincipal }[] = [];
  /** Registrations that still have an unreleased legacy reservation (L9). */
  readonly legacy = new Set<string>();
  reads = 0;
  constructor(private readonly directory: Directory) {}

  #live(row: Row | undefined, now: number): Claim | null { return row?.claim && now < row.claim.expiresAt ? row.claim : null; }
  #answer(registrationId: string, row: Row, claim: Claim) {
    return { claimId: claim.claimId, registrationId, worktreePath: claim.worktreePath, expiresAt: claim.expiresAt, holder: claim.holder, version: row.revision };
  }
  #collect(registrationId: string, now: number): Row | undefined {
    const row = this.rows.get(registrationId);
    if (row?.claim && !(now < row.claim.expiresAt)) { row.revision += 1; row.claim = null; }
    return row;
  }

  readSlot(registrationId: string, now: number) {
    this.reads++;
    const row = this.rows.get(registrationId);
    if (!row) return null;
    const live = this.#live(row, now);
    if (row.claim && !live) return { registrationId, version: row.revision + 1, claim: null };
    return { registrationId, version: row.revision, claim: live ? this.#answer(registrationId, row, live) : null };
  }
  readClaim(claimId: string, now: number) {
    this.reads++;
    for (const [registrationId, row] of this.rows) {
      const live = this.#live(row, now);
      if (live?.claimId === claimId) return this.#answer(registrationId, row, live);
    }
    return null;
  }
  acquire(request: ClaimAcquireRequest) {
    this.writes.push("acquire");
    const { registrationId, claimId, worktreePath, reason, holder, ttlMs, now } = request;
    if (!this.directory.parents.has(registrationId)) return { kind: "registration_missing" as const };
    const row = this.#collect(registrationId, now);
    if (row?.claim) return sameSession(row.claim.holder, holder) ? { kind: "held_by_same_session" as const } : { kind: "held_by_another_session" as const };
    if (this.legacy.has(registrationId)) return { kind: "held_by_another_session" as const };
    const next: Row = { revision: (row?.revision ?? 0) + 1, claim: { claimId, worktreePath, expiresAt: now + ttlMs, holder, reason } };
    this.rows.set(registrationId, next);
    return { kind: "acquired" as const, claim: { claimId, registrationId, worktreePath, expiresAt: now + ttlMs, version: next.revision } };
  }
  renew(request: ClaimRenewRequest) {
    this.writes.push("renew");
    const row = this.rows.get(request.registrationId), live = this.#live(row, request.now);
    if (!row || !live || live.claimId !== request.claimId) return { kind: "not_live" as const };
    if (!sameSession(live.holder, request.holder)) return { kind: "another_holder" as const };
    live.expiresAt = Math.max(live.expiresAt, request.now + request.ttlMs);
    return { kind: "renewed" as const, claim: { claimId: live.claimId, registrationId: request.registrationId, worktreePath: live.worktreePath, expiresAt: live.expiresAt, version: row.revision } };
  }
  #release(action: string, request: { registrationId: string; claimId: string; now: number; by: StoredPrincipal }, holder: CoordinationSessionRef | null) {
    this.writes.push(action);
    const row = this.rows.get(request.registrationId), live = this.#live(row, request.now);
    if (!row || !live || live.claimId !== request.claimId) return { kind: "not_live" as const };
    if (holder && !sameSession(live.holder, holder)) return { kind: "another_holder" as const };
    row.revision += 1;
    row.claim = null;
    this.audit.push({ action, registrationId: request.registrationId, claimId: request.claimId, by: request.by });
    return { kind: "released" as const, registrationId: request.registrationId, claimId: request.claimId, version: row.revision };
  }
  release(request: ClaimReleaseRequest) { return this.#release("release", request, request.holder); }
  forceRelease(request: ClaimForceReleaseRequest) { return this.#release("forceRelease", request, null); }
}

type Input = Record<string, unknown>;

function claimWorld() {
  const fixture = createWorld({ now: NOW });
  const directory = new Directory();
  const store = new MemoryClaimStore(directory);
  const worktrees = new Map<string, ReadonlySet<string>>([
    [REG, new Set([PATH, PATH_TWO])], [SIBLING, new Set([SIBLING_PATH])], [OTHER, new Set([OTHER_PATH])], [LOOSE, new Set([LOOSE_PATH])],
  ]);
  const hooks: { prepare?: () => void } = {};
  const leases = { prepared: 0, released: 0 };
  /** D3-5: the lifecycle holds of renew and both releases, and whether each was released inside admission. */
  const holds = { held: 0, released: 0, writesWhileHeld: [] as string[] };
  const base: ClaimPorts = {
    async prepare(request) {
      leases.prepared++;
      hooks.prepare?.();
      return { worktreeAvailable: worktrees.get(request.registrationId)?.has(request.worktreePath) ?? false, release: () => { leases.released++; } };
    },
    // D3-5: the registration's lifecycle hold of renew and both releases.
    async hold() {
      holds.held++;
      const writes = store.writes.length;
      return { release: () => { holds.released++; holds.writesWhileHeld.push(...store.writes.slice(writes)); } };
    },
    projectStatus: id => directory.statuses.get(id) ?? null,
    legacyOccupied: id => { store.reads++; return store.legacy.has(id); },
    readClaim: (claimId, now) => store.readClaim(claimId, now),
    acquire: request => store.acquire(request),
    renew: request => store.renew(request),
    release: request => store.release(request),
    forceRelease: request => store.forceRelease(request),
  };
  /** The ports the definitions use; a case may replace one store answer. */
  const ports: ClaimPorts = { ...base };
  const definitions = createClaimOperations({
    prepare: (request, signal) => ports.prepare(request, signal), hold: (id, signal) => ports.hold(id, signal), projectStatus: id => ports.projectStatus(id),
    legacyOccupied: (id, now) => ports.legacyOccupied(id, now), readClaim: (id, now) => ports.readClaim(id, now),
    acquire: request => ports.acquire(request), renew: request => ports.renew(request), release: request => ports.release(request),
    forceRelease: request => ports.forceRelease(request),
  });
  // The registry's sealed copies, as bootstrap would register them.
  const registry = new OperationRegistry();
  const operations = Object.fromEntries((Object.keys(definitions) as ClaimOperationId[]).map(id => [id, registry.register(definitions[id])])) as unknown as typeof definitions;
  const idempotency = new MemoryIdempotency();
  const resolver = new SqliteResourceResolver(directory, { reader: store, now: () => fixture.clock.now });
  const runner = new OperationRunner({ ...fixture.runtime({ idempotency }), resolver });

  const operatorOn = (id: ReturnType<typeof fixture.human>["id"], role: "operator" | "maintainer" | "reader" = "operator", projectId: ProjectId = PROJECT_A) =>
    fixture.grants.grant({ accountId: id, role, scope: { kind: "project", projectId } });
  const alice = fixture.human("alice"), bob = fixture.human("bob"), maria = fixture.human("maria"), carol = fixture.human("carol");
  const robot = fixture.agent("robot", "api");
  operatorOn(alice.id); operatorOn(bob.id); operatorOn(maria.id, "maintainer"); operatorOn(robot.id);
  /**
   * A fresh context of Alice's own credential presenting `session` (or none).
   * The fixture verifier holds one current session per credential, so a
   * context is used only while its session is the current one.
   */
  const aliceWith = (session: CoordinationSessionRef | null): AuthenticationContext => {
    fixture.verifier.update("provider_session", alice.credentialId, current => ({ ...current, coordinationSession: session }));
    return fixture.boundary("better-auth", "api").mint(presented({ providerSession: { secret: "cookie-alice" }, browserHeaders: true }));
  };
  const run = (id: ClaimOperationId, context: AuthenticationContext, input: Input, key?: string): Promise<RunResult<Record<string, unknown>>> =>
    runner.run(operations[id] as never, context, input, key === undefined ? {} : { idempotencyKey: key }) as Promise<RunResult<Record<string, unknown>>>;
  /** The slot and instance as the resolver answers them now. */
  const slot = (registrationId = REG) => resolver.resolve(claimSlotRef(registrationId));
  const instance = (registrationId: string, claimId: string) => resolver.resolve(claimInstanceRef(registrationId, claimId));
  return { fixture, directory, store, worktrees, hooks, leases, holds, ports, base, operations, definitions, registry, idempotency, resolver, runner,
    alice, bob, maria, carol, robot, aliceWith, run, slot, instance, operatorOn };
}
type ClaimWorld = ReturnType<typeof claimWorld>;

const refusal = (category: string, reason: string, effect: string | null = "not_started") => ({ ok: false, error: expect.objectContaining({ category, reason, effect }) });
const MASKED = refusal("not_found", "resource_not_found");
const HELD = refusal("claim_held", "claim_held_by_another_session");
const NO_SESSION = refusal("unauthenticated", "coordination_session_required");
const NOT_REGISTERED = refusal("not_found", "operation_not_registered");
const INVALID = refusal("invalid_request", "invalid_input");
const DISAGREED = refusal("outcome_unknown", "claim_store_disagreed", "unknown");

/** The value of a successful answer; fails the test otherwise. */
function valueOf(answer: RunResult<Record<string, unknown>>): Record<string, unknown> {
  if (!answer.ok) throw new Error(`refused: ${JSON.stringify(answer.error)}`);
  return answer.value;
}

/** Acquires the slot for `context` and returns the claim ID; fails the test otherwise. */
async function acquired(world: ClaimWorld, context: AuthenticationContext, input: Input = {}, key?: string): Promise<string> {
  const answer = await world.run("claim.acquire", context, { registrationId: REG, worktreePath: PATH, ...input }, key);
  if (!answer.ok) throw new Error(`acquire refused: ${JSON.stringify(answer.error)}`);
  return answer.value.claimId as string;
}

/** Runs `body` and expects that no store write happened. */
async function writesNothing<T>(world: ClaimWorld, body: () => Promise<T>): Promise<T> {
  const before = world.store.writes.length, audit = world.store.audit.length, rows = JSON.stringify([...world.store.rows]);
  const result = await body();
  expect(world.store.writes.slice(before)).toEqual([]);
  expect(world.store.audit).toHaveLength(audit);
  expect(JSON.stringify([...world.store.rows])).toBe(rows);
  return result;
}

describe("claim operations: definitions", () => {
  it("are four frozen, retained admitted mutations with the requirements, commit points, transitions and listeners of L4", () => {
    const { definitions, operations } = claimWorld();
    expect(Object.keys(definitions)).toEqual(["claim.acquire", "claim.renew", "claim.release", "claim.force_release"]);
    expect(Object.isFrozen(definitions)).toBe(true);
    const holder = { require: { kind: "all", of: [
      { kind: "project", permission: "claims:manage", resource: "claim" }, { kind: "predicate", predicate: "claim_holder", resource: "claim" },
      { kind: "same_project", resources: ["slot", "claim"] },
    ] }, liveSession: true };
    expect(definitions["claim.acquire"]).toMatchObject({
      kind: "mutation", retain: true, excludedListeners: ["worker", "offline"], transitions: ["slot"], effect: { mode: "admitted", commitPoint: "declared" },
      publicKeys: ["registrationId", "claimId", "worktreePath", "expiresAt"],
      requirement: { require: { kind: "all", of: [
        { kind: "project", permission: "claims:manage", resource: "registration" }, { kind: "predicate", predicate: "claim_holder_if_claimed", resource: "slot" },
        { kind: "same_project", resources: ["registration", "slot"] },
      ] }, liveSession: true },
    });
    expect(typeof definitions["claim.acquire"].acquire).toBe("function");
    expect(definitions["claim.renew"]).toMatchObject({
      retain: true, excludedListeners: ["worker", "offline"], effect: { mode: "admitted", commitPoint: "declared" }, requirement: holder,
      publicKeys: ["registrationId", "claimId", "worktreePath", "expiresAt"],
    });
    expect(definitions["claim.renew"].transitions).toBeUndefined();
    expect(definitions["claim.release"]).toMatchObject({
      retain: true, excludedListeners: ["worker", "offline"], transitions: ["claim", "slot"], requirement: holder, publicKeys: ["registrationId", "claimId", "released"],
    });
    expect(definitions["claim.force_release"]).toMatchObject({
      retain: true, excludedListeners: ["mcp", "worker", "offline"], transitions: ["claim", "slot"], publicKeys: ["registrationId", "claimId", "released"],
      requirement: { require: { kind: "all", of: [{ kind: "project", permission: "runtime:administer", resource: "claim" }, { kind: "same_project", resources: ["slot", "claim"] }] }, agents: false },
    });
    // Both releases commit at entry; force release needs no session. D3-5: every one of the four waits outside admission
    // for the registration's lifecycle hold (acquire: inside its preparation), held through the write and its confirmation.
    for (const id of ["claim.release", "claim.force_release"] as const) expect(definitions[id].effect.commitPoint).toBeUndefined();
    for (const id of ["claim.acquire", "claim.renew", "claim.release", "claim.force_release"] as const) expect(typeof definitions[id].acquire).toBe("function");
    expect("liveSession" in definitions["claim.force_release"].requirement).toBe(false);
    // The registry seals each one unchanged.
    for (const id of Object.keys(definitions) as ClaimOperationId[]) expect(operations[id].requirement).toEqual(definitions[id].requirement);
  });

  it("refuses invalid ports, and calls only the ports bound at construction", () => {
    const { base } = claimWorld();
    for (const name of Object.keys(base) as (keyof ClaimPorts)[]) {
      expect(() => createClaimOperations({ ...base, [name]: undefined } as unknown as ClaimPorts), name).toThrow(TypeError);
    }
    expect(() => createClaimOperations(null as unknown as ClaimPorts)).toThrow(TypeError);
  });
});

describe("claim.acquire", () => {
  it("reserves the slot for the caller's session and releases exactly the receipt", async () => {
    const world = claimWorld();
    const answer = await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH, reason: " review " });
    expect(answer).toMatchObject({ ok: true, replayed: false });
    const value = valueOf(answer);
    expect(Object.keys(value)).toEqual(["registrationId", "claimId", "worktreePath", "expiresAt"]);
    expect(value).toEqual({ registrationId: REG, claimId: expect.stringMatching(/^[0-9a-f-]{36}$/), worktreePath: PATH, expiresAt: iso(NOW + 1800 * 1000) });
    // The store holds the full session reference by value and the trimmed reason; the receipt holds neither.
    expect(world.store.rows.get(REG)).toEqual({ revision: 1, claim: { claimId: value.claimId, worktreePath: PATH, expiresAt: NOW + 1_800_000, holder: world.alice.session, reason: "review" } });
    expect(JSON.stringify(value)).not.toMatch(/session|review|provider-alice|holder/);
    expect(world.store.writes).toEqual(["acquire"]);
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
    expect(world.slot()).toMatchObject({ projectId: PROJECT_A, version: 1, relation: { kind: "claim", holder: world.alice.session } });
    expect(world.instance(REG, value.claimId as string)).toMatchObject({ projectId: PROJECT_A, relation: { holder: world.alice.session } });
  });

  it("takes the TTL in whole seconds from 30 to 1800 and refuses every other input before any effect", async () => {
    const world = claimWorld();
    await writesNothing(world, async () => {
      for (const input of [
        { ttlSeconds: 29 }, { ttlSeconds: 1801 }, { ttlSeconds: 30.5 }, { ttlSeconds: "60" }, { worktreePath: `/${"p".repeat(2048)}` }, { worktreePath: "relative" },
        { reason: "r".repeat(241) }, { owner: "alice" }, { start: true }, { responseMode: "full" }, { force: true }, { token: "wsi_x" }, { reservationId: "r-1" },
        { holder: world.bob.session }, { session: world.bob.session.id }, { registrationId: "bad id" }, { expectedMappingVersion: 0 },
      ]) {
        expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH, ...input }), JSON.stringify(input)).toMatchObject(INVALID);
      }
      expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId: UNKNOWN_CLAIM, ttlSeconds: 1801 })).toMatchObject(INVALID);
      expect(await world.run("claim.release", world.alice.context, { registrationId: REG })).toMatchObject(INVALID);
      expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId: UNKNOWN_CLAIM, force: true })).toMatchObject(INVALID);
    });
    expect(world.leases.prepared).toBe(0);
    const answer = await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH, ttlSeconds: 30 });
    expect(answer).toMatchObject({ ok: true, value: { expiresAt: iso(NOW + 30_000) } });
  });

  it("refuses a stale expected mapping version and accepts the current one", async () => {
    const world = claimWorld();
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH, expectedMappingVersion: 4 }))
        .toMatchObject(refusal("conflict", "mapping_version_conflict"));
    });
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
    expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH, expectedMappingVersion: 5 })).toMatchObject({ ok: true });
  });

  it("refuses a worktree that is not a discovered worktree of that registration, after the fresh decision", async () => {
    const world = claimWorld();
    await writesNothing(world, async () => {
      for (const worktreePath of ["/repo/a/.worktrees/missing", SIBLING_PATH, OTHER_PATH]) {
        expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath })).toMatchObject(refusal("conflict", "worktree_unavailable"));
      }
    });
    expect(world.leases).toEqual({ prepared: 3, released: 3 });
    // An unauthorized caller learns nothing about the worktrees: the decision comes first.
    expect(await world.run("claim.acquire", world.carol.context, { registrationId: REG, worktreePath: "/repo/a/.worktrees/missing" })).toMatchObject(MASKED);
  });

  it("refuses an archived parent project, while release and force release stay possible", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    world.directory.statuses.set(PROJECT_A, "archived");
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.bob.context, { registrationId: SIBLING, worktreePath: SIBLING_PATH })).toMatchObject(refusal("conflict", "project_archived"));
      expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId })).toMatchObject(refusal("conflict", "project_archived"));
    });
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId })).toMatchObject({ ok: true, value: { released: true } });
    const second = await acquired(world, world.bob.context, {}).catch(() => null);
    expect(second).toBeNull();
    world.directory.statuses.set(PROJECT_A, "active");
    const third = await acquired(world, world.bob.context);
    world.directory.statuses.set(PROJECT_A, "archived");
    expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId: third })).toMatchObject({ ok: true });
  });

  it("refuses a second fresh acquisition by the holding session before its commit point", async () => {
    const world = claimWorld();
    await acquired(world, world.alice.context);
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH_TWO })).toMatchObject(refusal("conflict", "claim_already_held"));
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }, "fresh-key")).toMatchObject(refusal("conflict", "claim_already_held"));
    });
    expect(world.store.writes).toEqual(["acquire"]);
  });

  it("is open to full authority on a parentless registration, and masked for every account", async () => {
    const world = claimWorld();
    world.fixture.grants.grant({ accountId: world.alice.id, role: "admin", scope: { kind: "installation" } });
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: LOOSE, worktreePath: LOOSE_PATH })).toMatchObject(MASKED);
    });
    const installation = world.fixture.installation("api");
    expect(await world.run("claim.acquire", installation.context, { registrationId: LOOSE, worktreePath: LOOSE_PATH })).toMatchObject({ ok: true, value: { registrationId: LOOSE } });
    expect(world.slot(LOOSE)).toMatchObject({ projectId: null, relation: { holder: installation.session } });
  });

  it("refuses an unreleased legacy reservation as held by another session before its commit point (L9)", async () => {
    const world = claimWorld();
    world.store.legacy.add(REG);
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }, "k-legacy")).toMatchObject(HELD);
    });
    // Refused before the commit point: the reservation was given back, nothing is retained under the key.
    expect(world.idempotency.states()).toEqual([]);
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
    // A sibling of the same parent is not occupied; once the legacy reservation is released, the same key acquires.
    expect(await world.run("claim.acquire", world.bob.context, { registrationId: SIBLING, worktreePath: SIBLING_PATH })).toMatchObject({ ok: true });
    world.store.legacy.delete(REG);
    expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }, "k-legacy")).toMatchObject({ ok: true });
    // An answer that is not a boolean is never an allowance.
    for (const answer of [undefined, 1, "false", null, Promise.resolve(false)]) {
      const fresh = claimWorld();
      fresh.ports.legacyOccupied = () => answer as never;
      await writesNothing(fresh, async () => {
        expect(await fresh.run("claim.acquire", fresh.alice.context, { registrationId: REG, worktreePath: PATH }), String(answer))
          .toMatchObject({ ok: false, error: expect.objectContaining({ category: "internal", effect: "not_started" }) });
      });
    }
  });

  it("never counts a store answer that contradicts the decision as a success", async () => {
    const world = claimWorld();
    // A legacy reservation taken after the occupancy read: only the store's compare-and-set sees it.
    world.ports.legacyOccupied = () => false;
    world.store.legacy.add(REG);
    const answer = await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }, "k-legacy");
    expect(answer).toMatchObject(refusal("outcome_unknown", "claim_store_disagreed", "unknown"));
    expect(world.store.rows.get(REG)).toBeUndefined();
    expect(world.idempotency.states()).toEqual(["unknown"]);
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
    // Every other contradiction of the store is reported the same way, never with a receipt.
    for (const [name, change] of [
      ["registration missing", () => ({ kind: "registration_missing" as const })],
      ["another claim ID", (request: ClaimAcquireRequest) => ({ kind: "acquired" as const, claim: { ...request, claimId: UNKNOWN_CLAIM, expiresAt: request.now + request.ttlMs, version: 9 } })],
      ["a shorter expiry", (request: ClaimAcquireRequest) => ({ kind: "acquired" as const, claim: { ...request, expiresAt: request.now + 1, version: 9 } })],
      ["an old version", (request: ClaimAcquireRequest) => ({ kind: "acquired" as const, claim: { ...request, expiresAt: request.now + request.ttlMs, version: 0 } })],
      ["a pending answer", () => Promise.resolve({ kind: "registration_missing" as const }) as never],
    ] as const) {
      const fresh = claimWorld();
      fresh.ports.acquire = change as ClaimPorts["acquire"];
      expect(await fresh.run("claim.acquire", fresh.alice.context, { registrationId: REG, worktreePath: PATH }), name).toMatchObject(refusal("outcome_unknown", "claim_store_disagreed", "unknown"));
    }
  });

  it("requires exactly the next version over an existing slot row, and any positive one for a registration's first claim (finding 07)", async () => {
    // A store that wrote the claim at a version two above the empty one, and answers it consistently: still never a success.
    const world = claimWorld();
    const old = await acquired(world, world.alice.context);
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId: old })).toMatchObject({ ok: true });
    expect(world.slot()).toMatchObject({ version: 2, relation: { holder: null } });
    world.ports.acquire = request => {
      const answer = world.base.acquire(request);
      if (answer.kind !== "acquired") throw new Error("the store did not acquire");
      world.store.rows.get(REG)!.revision += 1;
      return { kind: "acquired", claim: { ...answer.claim, version: answer.claim.version + 1 } };
    };
    expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }, "k-skip")).toMatchObject(DISAGREED);
    expect(world.idempotency.states()).toEqual(["unknown"]);
    // The same answer at the resolved version itself is never a success either.
    const same = claimWorld();
    const first = await acquired(same, same.alice.context);
    expect(await same.run("claim.release", same.alice.context, { registrationId: REG, claimId: first })).toMatchObject({ ok: true });
    same.ports.acquire = request => {
      const answer = same.base.acquire(request);
      if (answer.kind !== "acquired") throw new Error("the store did not acquire");
      return { kind: "acquired", claim: { ...answer.claim, version: 2 } };
    };
    expect(await same.run("claim.acquire", same.alice.context, { registrationId: REG, worktreePath: PATH })).toMatchObject(DISAGREED);
    // A registration without a slot row: the store's floor decides the first version, so any positive one counts.
    const fresh = claimWorld();
    fresh.ports.acquire = request => {
      const answer = fresh.base.acquire(request);
      if (answer.kind !== "acquired") throw new Error("the store did not acquire");
      fresh.store.rows.get(REG)!.revision = 7;
      return { kind: "acquired", claim: { ...answer.claim, version: 7 } };
    };
    const claimId = await acquired(fresh, fresh.alice.context);
    expect(fresh.slot()).toMatchObject({ version: 7, relation: { holder: fresh.alice.session } });
    expect(fresh.instance(REG, claimId)).not.toBeNull();
  });

  it("states an expiry up to the contract's latest instant, and refuses one past it before the commit point (finding 08)", async () => {
    const world = claimWorld();
    // An agent caller: its authority does not depend on the age of a login.
    world.fixture.clock.now = CLAIM_INSTANT_MAX_MS - 30_000;
    expect(valueOf(await world.run("claim.acquire", world.robot.context, { registrationId: REG, worktreePath: PATH, ttlSeconds: 30 })))
      .toMatchObject({ expiresAt: "9999-12-31T23:59:59.999Z" });
    const late = claimWorld();
    late.fixture.clock.now = CLAIM_INSTANT_MAX_MS - 29_999;
    await writesNothing(late, async () => {
      expect(await late.run("claim.acquire", late.robot.context, { registrationId: REG, worktreePath: PATH, ttlSeconds: 30 }, "k-late")).toMatchObject(refusal("internal", "invalid_clock"));
    });
    // Refused before its commit point: nothing is retained under the key.
    expect(late.idempotency.states()).toEqual([]);
  });

  it("keeps two sibling registrations of one parent independent", async () => {
    const world = claimWorld();
    const first = await acquired(world, world.alice.context);
    const second = await world.run("claim.acquire", world.bob.context, { registrationId: SIBLING, worktreePath: SIBLING_PATH });
    expect(second).toMatchObject({ ok: true, value: { registrationId: SIBLING } });
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId: first })).toMatchObject({ ok: true });
    expect(world.slot(REG)).toMatchObject({ relation: { holder: null } });
    expect(world.slot(SIBLING)).toMatchObject({ relation: { holder: world.bob.session } });
  });
});

describe("claims: the live coordination session", () => {
  it("refuses acquire, renew and release without a session before any lookup (control 3)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.aliceWith(world.alice.session));
    const bare = world.aliceWith(null);
    await writesNothing(world, async () => {
      for (const [id, input] of [
        ["claim.acquire", { registrationId: SIBLING, worktreePath: SIBLING_PATH }], ["claim.renew", { registrationId: REG, claimId }], ["claim.release", { registrationId: REG, claimId }],
      ] as const) {
        world.directory.reads = 0; world.store.reads = 0;
        expect(await world.run(id, bare, input), id).toMatchObject(NO_SESSION);
        expect([world.directory.reads, world.store.reads], id).toEqual([0, 0]);
      }
    });
    expect(world.leases.prepared).toBe(1);
    // An operator without a session is refused the same way, and is never coerced into a credential.
    expect(await world.run("claim.acquire", world.fixture.operator(), { registrationId: SIBLING, worktreePath: SIBLING_PATH })).toMatchObject(NO_SESSION);
  });

  it("does not let another session of the same principal and credential renew, release or take the claim (control 4)", async () => {
    const world = claimWorld();
    const first = world.alice.session;
    const claimId = await acquired(world, world.aliceWith(first));
    const other = world.aliceWith(credentialSession("session-alice-tab-2", "provider_session", world.alice.credentialId));
    await writesNothing(world, async () => {
      expect(await world.run("claim.renew", other, { registrationId: REG, claimId })).toMatchObject(HELD);
      expect(await world.run("claim.release", other, { registrationId: REG, claimId })).toMatchObject(HELD);
      expect(await world.run("claim.acquire", other, { registrationId: REG, worktreePath: PATH })).toMatchObject(HELD);
    });
    expect(world.slot()).toMatchObject({ relation: { holder: first } });
  });

  it("does not adopt a claim for a session that differs only in its generation or in one binding fact", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.aliceWith(world.alice.session));
    // The same session ID under a later generation: presentable by Alice's credential, still not the holder.
    const later = world.aliceWith(credentialSession(world.alice.session.id, "provider_session", world.alice.credentialId, { generation: 2 }));
    await writesNothing(world, async () => {
      expect(await world.run("claim.renew", later, { registrationId: REG, claimId })).toMatchObject(HELD);
      expect(await world.run("claim.release", later, { registrationId: REG, claimId })).toMatchObject(HELD);
      expect(await world.run("claim.acquire", later, { registrationId: REG, worktreePath: PATH })).toMatchObject(HELD);
    });
    // A stored holder under Alice's session ID with any other binding fact is another session's claim.
    const caller = world.aliceWith(world.alice.session);
    for (const holder of [
      credentialSession(world.alice.session.id, "provider_session", world.alice.credentialId, { credentialGeneration: 2 }),
      credentialSession(world.alice.session.id, "provider_session", "provider-bob"),
      credentialSession(world.alice.session.id, "agent_token", world.alice.credentialId),
      localOperatorSession(world.alice.session.id),
    ]) {
      world.store.rows.set(REG, { revision: 1, claim: { claimId, worktreePath: PATH, expiresAt: NOW + MINUTE, holder, reason: null } });
      await writesNothing(world, async () => {
        expect(await world.run("claim.renew", caller, { registrationId: REG, claimId }), JSON.stringify(holder)).toMatchObject(HELD);
        expect(await world.run("claim.release", caller, { registrationId: REG, claimId })).toMatchObject(HELD);
        expect(await world.run("claim.acquire", caller, { registrationId: REG, worktreePath: PATH })).toMatchObject(HELD);
      });
    }
  });

  it("never gives another session of the same principal the first session's acquisition under its key", async () => {
    const world = claimWorld();
    const firstContext = world.aliceWith(world.alice.session);
    const firstAnswer = await world.run("claim.acquire", firstContext, { registrationId: REG, worktreePath: PATH }, "k-acquire");
    expect(firstAnswer).toMatchObject({ ok: true });
    const otherSession = credentialSession("session-alice-tab-2", "provider_session", world.alice.credentialId);
    const input = { registrationId: REG, worktreePath: PATH };
    // While the first claim is live: the record is read and decided on its own (empty) commit point first, then its
    // fingerprint, bound to the first session, refuses the replay (runner order for an operation with transitions).
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.aliceWith(otherSession), input, "k-acquire")).toMatchObject(refusal("conflict", "idempotency_conflict"));
    });
    // The first session itself replays its receipt.
    expect(await world.run("claim.acquire", world.aliceWith(world.alice.session), input, "k-acquire")).toEqual({ ...firstAnswer, replayed: true });
    // Once the slot is empty again, the answer is the same: never the first session's receipt, never a claim it did not take.
    const claimId = valueOf(firstAnswer).claimId as string;
    expect(await world.run("claim.release", world.aliceWith(world.alice.session), { registrationId: REG, claimId })).toMatchObject({ ok: true });
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.aliceWith(otherSession), input, "k-acquire")).toMatchObject(refusal("conflict", "idempotency_conflict"));
    });
    expect(world.slot()).toMatchObject({ relation: { holder: null } });
  });
});

describe("claim.renew", () => {
  it("never shortens the claim and keeps the slot version", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    const before = world.slot();
    world.fixture.clock.now = NOW + 10_000;
    const shorter = await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId, ttlSeconds: 60 });
    expect(shorter).toEqual({ ok: true, replayed: false, value: { registrationId: REG, claimId, worktreePath: PATH, expiresAt: iso(NOW + 1_800_000) } });
    world.fixture.clock.now = NOW + 600_000;
    const longer = await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId });
    expect(longer).toMatchObject({ ok: true, value: { expiresAt: iso(NOW + 600_000 + 1_800_000) } });
    expect(Object.keys(valueOf(longer))).toEqual(["registrationId", "claimId", "worktreePath", "expiresAt"]);
    expect(world.slot()?.version).toBe(before?.version);
    expect(world.store.writes).toEqual(["acquire", "renew", "renew"]);
  });

  it("is refused at the exact expiry instant: the instance no longer resolves (control 5)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context, { ttlSeconds: 60 });
    world.fixture.clock.now = NOW + MINUTE;
    await writesNothing(world, async () => {
      expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId })).toMatchObject(MASKED);
      expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId })).toMatchObject(MASKED);
      expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId })).toMatchObject(MASKED);
    });
    // The elapsed slot is empty at the revision above; the next acquisition takes the one above that.
    expect(world.slot()).toMatchObject({ version: 2, relation: { holder: null } });
    expect(await world.run("claim.acquire", world.bob.context, { registrationId: REG, worktreePath: PATH })).toMatchObject({ ok: true });
    expect(world.slot()).toMatchObject({ version: 3, relation: { holder: world.bob.session } });
  });

  it("treats a store read that contradicts the phase's resolution as internal before the commit point", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    world.ports.readClaim = () => null;
    await writesNothing(world, async () => {
      expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId })).toMatchObject(refusal("internal", "claim_read_inconsistent"));
    });
    world.ports.readClaim = world.base.readClaim;
    world.ports.renew = request => ({ kind: "renewed", claim: { claimId: request.claimId, registrationId: request.registrationId, worktreePath: PATH, expiresAt: request.now + 1, version: 1 } });
    expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId })).toMatchObject(refusal("outcome_unknown", "claim_store_disagreed", "unknown"));
  });

  it("never renews a stored claim the contract cannot express, before the commit point (finding 08)", async () => {
    for (const [name, change] of [
      ["a path with a control character", { worktreePath: "/repo/a/\u0007bell" }],
      ["a relative path", { worktreePath: "repo/a" }],
      ["a path one unit too long", { worktreePath: `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH)}` }],
      ["a path with a lone surrogate", { worktreePath: "/repo/a\udc00" }],
      ["an expiry past the latest receipt instant", { expiresAt: CLAIM_INSTANT_MAX_MS + 1 }],
    ] as const) {
      const world = claimWorld();
      const claimId = await acquired(world, world.alice.context);
      world.ports.readClaim = (id, now) => {
        const current = world.base.readClaim(id, now);
        return current === null ? null : { ...current, ...change };
      };
      await writesNothing(world, async () => {
        expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId }, `k-${name.replaceAll(" ", "-")}`), name)
          .toMatchObject(refusal("internal", "invalid_stored_claim"));
      });
      expect(world.idempotency.states(), name).toEqual([]);
    }
  });

  it("renews to the contract's latest instant and refuses a renewal past it before the commit point (finding 08)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.robot.context);
    const row = world.store.rows.get(REG)!;
    // The stored claim is live and expressible; only the renewal's own expiry is out of the receipt's domain.
    row.claim!.expiresAt = CLAIM_INSTANT_MAX_MS - 1;
    world.fixture.clock.now = CLAIM_INSTANT_MAX_MS - 10_000;
    await writesNothing(world, async () => {
      expect(await world.run("claim.renew", world.robot.context, { registrationId: REG, claimId, ttlSeconds: 30 })).toMatchObject(refusal("internal", "invalid_clock"));
    });
    world.fixture.clock.now = CLAIM_INSTANT_MAX_MS - 30_000;
    expect(valueOf(await world.run("claim.renew", world.robot.context, { registrationId: REG, claimId, ttlSeconds: 30 })))
      .toEqual({ registrationId: REG, claimId, worktreePath: PATH, expiresAt: "9999-12-31T23:59:59.999Z" });
  });
});

describe("claim.release and claim.force_release", () => {
  it("release the caller's claim, record the acting principal and leave the slot empty at a new version", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    const answer = await world.run("claim.release", world.alice.context, { registrationId: REG, claimId });
    expect(answer).toEqual({ ok: true, replayed: false, value: { registrationId: REG, claimId, released: true } });
    expect(world.store.audit).toEqual([{ action: "release", registrationId: REG, claimId, by: { kind: "account", accountId: world.alice.id } }]);
    expect(world.slot()).toMatchObject({ version: 2, relation: { holder: null } });
    expect(world.instance(REG, claimId)).toBeNull();
  });

  it("let a human holding runtime:administer break another session's claim, recorded for audit", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId })).toEqual({
      ok: true, replayed: false, value: { registrationId: REG, claimId, released: true },
    });
    expect(world.store.audit).toEqual([{ action: "forceRelease", registrationId: REG, claimId, by: { kind: "account", accountId: world.maria.id } }]);
    expect(world.slot()).toMatchObject({ relation: { holder: null } });
  });

  it("refuse a forced release by an agent, by a human without the permission, and by a human who cannot see the project (control 2)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    await writesNothing(world, async () => {
      expect(await world.run("claim.force_release", world.robot.context, { registrationId: REG, claimId })).toMatchObject(refusal("forbidden", "human_only"));
      expect(await world.run("claim.force_release", world.bob.context, { registrationId: REG, claimId })).toMatchObject(refusal("forbidden", "permission_denied"));
      expect(await world.run("claim.force_release", world.carol.context, { registrationId: REG, claimId })).toMatchObject(MASKED);
      // An agent the project is invisible to learns nothing, not even that only humans may act.
      const stranger = world.fixture.agent("stranger", "api");
      expect(await world.run("claim.force_release", stranger.context, { registrationId: REG, claimId })).toMatchObject(MASKED);
    });
  });

  it("are not registered on the listeners L4 excludes, for a valid input of each operation, in token, better-auth and open mode, full authority too (control 1)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    world.fixture.verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
    const open = (listener: "mcp" | "worker") => world.fixture.boundary("open", listener).mint(presented());
    const offline = [mintOfflineContext({ mode: "token", lockHeld: () => true }), mintOfflineContext({ mode: "open", lockHeld: () => true })];
    const mcp = [world.fixture.installation("mcp").context, world.fixture.agent("mcp-agent", "mcp").context, open("mcp")];
    const worker = [world.fixture.installation("worker").context, world.fixture.agent("worker-agent", "worker").context, open("worker")];
    // Each input would parse for its operation; only the listener refuses it.
    const valid: Record<ClaimOperationId, Input> = {
      "claim.acquire": { registrationId: SIBLING, worktreePath: SIBLING_PATH },
      "claim.renew": { registrationId: REG, claimId },
      "claim.release": { registrationId: REG, claimId },
      "claim.force_release": { registrationId: REG, claimId },
    };
    await writesNothing(world, async () => {
      for (const context of [...mcp, ...worker, ...offline]) {
        expect(await world.run("claim.force_release", context, valid["claim.force_release"])).toMatchObject(NOT_REGISTERED);
      }
      for (const id of ["claim.acquire", "claim.renew", "claim.release"] as const) {
        for (const context of [...worker, ...offline]) expect(await world.run(id, context, valid[id]), id).toMatchObject(NOT_REGISTERED);
      }
    });
    // No excluded listener reached the preparation.
    expect(world.leases.prepared).toBe(1);
    for (const id of ["claim.acquire", "claim.renew", "claim.release", "claim.force_release"] as const) {
      expect(world.registry.availableOn(id, "api") && world.registry.availableOn(id, "unix")).toBe(true);
      expect(world.registry.availableOn(id, "mcp")).toBe(id !== "claim.force_release");
      expect(world.registry.availableOn(id, "worker") || world.registry.availableOn(id, "offline")).toBe(false);
    }
  });

  it("refuse an excluded listener before the input is parsed: an invalid input there is not registered, not invalid", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    const offline = mintOfflineContext({ mode: "token", lockHeld: () => true });
    const garbage: unknown[] = [{ registrationId: REG, claimId, worktreePath: PATH, owner: "legacy" }, "not even an object", null];
    await writesNothing(world, async () => {
      for (const input of garbage) {
        for (const context of [world.fixture.installation("mcp").context, world.fixture.installation("worker").context, offline]) {
          expect(await world.run("claim.force_release", context, input as Input), JSON.stringify(input)).toMatchObject(NOT_REGISTERED);
        }
        for (const id of ["claim.acquire", "claim.renew", "claim.release"] as const) {
          for (const context of [world.fixture.installation("worker").context, offline]) expect(await world.run(id, context, input as Input), id).toMatchObject(NOT_REGISTERED);
        }
        // The control: the same input on a listener that serves the operation is refused as invalid.
        expect(await world.run("claim.force_release", world.maria.context, input as Input), JSON.stringify(input)).toMatchObject(INVALID);
      }
    });
  });

  it("follow decision 47 for a forced release of another session's live claim: the installation actor on the API in token and open mode, never an agent, never mcp, worker or offline (K4-01)", async () => {
    // Dispositions decision 47, row 1.15, owner decision fb1567d5: in open and token mode the dashboard and the CLI keep the
    // forced release, and on the API the dashboard is the installation actor. Agents never; mcp, worker and offline for nobody.
    const anonymous = (world: ClaimWorld, listener: "api" | "mcp" | "worker") => {
      world.fixture.verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
      return world.fixture.boundary("open", listener).mint(presented());
    };
    const allowed: ReadonlyArray<readonly [string, (world: ClaimWorld) => AuthenticationContext]> = [
      ["token-mode installation on the API", world => world.fixture.installation("api").context],
      ["open-mode anonymous installation on the API", world => anonymous(world, "api")],
    ];
    for (const [name, contextOf] of allowed) {
      const world = claimWorld();
      const claimId = await acquired(world, world.alice.context);
      expect(await world.run("claim.force_release", contextOf(world), { registrationId: REG, claimId }), name)
        .toEqual({ ok: true, replayed: false, value: { registrationId: REG, claimId, released: true } });
      expect(world.store.audit, name).toEqual([{ action: "forceRelease", registrationId: REG, claimId, by: { kind: "installation" } }]);
      expect(world.slot(), name).toMatchObject({ version: 2, relation: { holder: null } });
    }
    // Refused rows, against one live claim of Alice's session: nothing is written and the claim stays hers.
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    // No agent can hold runtime:administer: maintainer and admin are human-only roles (`roleDefinitions`), so a maintainer
    // grant to an agent is not an allowed grant and confers nothing, not even visibility (`effectivePermissions`).
    expect(grantAllowed("maintainer", "agent", { kind: "project", projectId: PROJECT_A })).toBe(false);
    expect(grantAllowed("admin", "agent", { kind: "installation" })).toBe(false);
    const agentOn = (name: string, listener: "api" | "mcp" | "worker", role: "operator" | "maintainer") => {
      const agent = world.fixture.agent(name, listener);
      world.operatorOn(agent.id, role);
      return agent.context;
    };
    const refused: ReadonlyArray<readonly [string, AuthenticationContext, ReturnType<typeof refusal>]> = [
      // Visible (operator on the claim's project, so claims:manage) but an agent: the human-only flag refuses it before any
      // permission is evaluated, so it never reaches the missing runtime:administer.
      ["operator agent on the API", agentOn("operator-agent-api", "api", "operator"), refusal("forbidden", "human_only")],
      // An agent whose only grant is maintainer holds no allowed grant: the project is invisible to it, and masking precedes
      // the human-only flag, so it learns nothing about the claim.
      ["agent granted only maintainer on the API", agentOn("maintainer-agent-api", "api", "maintainer"), MASKED],
      // On an excluded listener nothing about the actor is consulted.
      ["operator agent on mcp", agentOn("operator-agent-mcp", "mcp", "operator"), NOT_REGISTERED],
      ["operator agent on the worker", agentOn("operator-agent-worker", "worker", "operator"), NOT_REGISTERED],
      ["token-mode installation on mcp", world.fixture.installation("mcp").context, NOT_REGISTERED],
      ["token-mode installation on the worker", world.fixture.installation("worker").context, NOT_REGISTERED],
      ["open-mode anonymous installation on mcp", anonymous(world, "mcp"), NOT_REGISTERED],
      ["open-mode anonymous installation on the worker", anonymous(world, "worker"), NOT_REGISTERED],
      ["token-mode offline operator", mintOfflineContext({ mode: "token", lockHeld: () => true }), NOT_REGISTERED],
      ["open-mode offline operator", mintOfflineContext({ mode: "open", lockHeld: () => true }), NOT_REGISTERED],
    ];
    await writesNothing(world, async () => {
      for (const [name, context, expected] of refused) {
        expect(await world.run("claim.force_release", context, { registrationId: REG, claimId }), name).toMatchObject(expected);
      }
    });
    expect(world.store.audit).toEqual([]);
    expect(world.instance(REG, claimId)).toMatchObject({ relation: { holder: world.alice.session } });
  });

  it("count a release only with the requested claim ID and exactly the next slot version, for both releases (finding 07)", async () => {
    for (const id of ["claim.release", "claim.force_release"] as const) {
      for (const wrong of ["claim ID", "version above the next", "unchanged version"] as const) {
        const world = claimWorld();
        const claimId = await acquired(world, world.alice.context);
        // The store released the requested claim; its answer names another claim or another version.
        const answer = (request: ClaimReleaseRequest | ClaimForceReleaseRequest) => {
          const stored = id === "claim.release" ? world.base.release(request as ClaimReleaseRequest) : world.base.forceRelease(request);
          if (stored.kind !== "released") throw new Error("the store did not release");
          if (wrong === "version above the next") world.store.rows.get(REG)!.revision += 1;
          const version = wrong === "version above the next" ? stored.version + 1 : wrong === "unchanged version" ? stored.version - 1 : stored.version;
          return { kind: "released" as const, registrationId: stored.registrationId, claimId: wrong === "claim ID" ? UNKNOWN_CLAIM : stored.claimId, version };
        };
        if (id === "claim.release") world.ports.release = answer; else world.ports.forceRelease = answer;
        const context = id === "claim.release" ? world.alice.context : world.maria.context;
        expect(await world.run(id, context, { registrationId: REG, claimId }, "k-release"), `${id}: ${wrong}`).toMatchObject(DISAGREED);
        expect(world.idempotency.states(), `${id}: ${wrong}`).toEqual(["unknown"]);
      }
    }
  });

  it("answer not found for an empty slot and for a stale claim ID, and never release whatever is current", async () => {
    const world = claimWorld();
    const old = await acquired(world, world.alice.context);
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId: old })).toMatchObject({ ok: true });
    await writesNothing(world, async () => {
      expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId: old })).toMatchObject(MASKED);
      expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId: old })).toMatchObject(MASKED);
    });
    const current = await acquired(world, world.bob.context);
    await writesNothing(world, async () => {
      expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId: old })).toMatchObject(MASKED);
      expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId: old })).toMatchObject(MASKED);
    });
    expect(world.instance(REG, current)).toMatchObject({ relation: { holder: world.bob.session } });
  });

  it("address a claim only through its own registration: a sibling, another project or an unknown ID is not found (control 6)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    await acquired(world, world.bob.context, { registrationId: SIBLING, worktreePath: SIBLING_PATH }).catch(() => null);
    const otherProject = world.fixture.human("dora");
    world.operatorOn(otherProject.id, "maintainer", PROJECT_B);
    const otherClaim = await acquired(world, otherProject.context, { registrationId: OTHER, worktreePath: OTHER_PATH });
    await writesNothing(world, async () => {
      for (const id of ["claim.renew", "claim.release"] as const) {
        expect(await world.run(id, world.alice.context, { registrationId: SIBLING, claimId }), `${id} sibling`).toMatchObject(MASKED);
        expect(await world.run(id, world.alice.context, { registrationId: REG, claimId: UNKNOWN_CLAIM }), `${id} unknown`).toMatchObject(MASKED);
        expect(await world.run(id, world.alice.context, { registrationId: OTHER, claimId: otherClaim }), `${id} invisible`).toMatchObject(MASKED);
        expect(await world.run(id, world.alice.context, { registrationId: REG, claimId: otherClaim }), `${id} other pair`).toMatchObject(MASKED);
      }
      expect(await world.run("claim.force_release", world.maria.context, { registrationId: SIBLING, claimId })).toMatchObject(MASKED);
      expect(await world.run("claim.force_release", world.maria.context, { registrationId: OTHER, claimId: otherClaim })).toMatchObject(MASKED);
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: OTHER, worktreePath: OTHER_PATH })).toMatchObject(MASKED);
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: "reg-missing", worktreePath: PATH })).toMatchObject(MASKED);
    });
  });

  it("replay a release receipt while the slot stays empty, and answer resource_changed once a successor holds it (control 9)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    const first = await world.run("claim.release", world.alice.context, { registrationId: REG, claimId }, "k-release");
    expect(first).toMatchObject({ ok: true });
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId }, "k-release")).toEqual({ ...first, replayed: true });
    const successor = await acquired(world, world.bob.context);
    await writesNothing(world, async () => {
      expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId }, "k-release")).toMatchObject(refusal("conflict", "resource_changed"));
    });
    expect(world.instance(REG, successor)).toMatchObject({ relation: { holder: world.bob.session } });
  });

  it("answer resource_changed to the replay of an acquisition after the slot changed hands (control 9)", async () => {
    const world = claimWorld();
    const input = { registrationId: REG, worktreePath: PATH };
    const first = await world.run("claim.acquire", world.alice.context, input, "k-acquire");
    const claimId = valueOf(first).claimId as string;
    // Renewal does not change the slot version, so the receipt still replays.
    expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId })).toMatchObject({ ok: true });
    expect(await world.run("claim.acquire", world.alice.context, input, "k-acquire")).toEqual({ ...first, replayed: true });
    await world.run("claim.release", world.alice.context, { registrationId: REG, claimId });
    const successor = await acquired(world, world.bob.context);
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, input, "k-acquire")).toMatchObject(refusal("conflict", "resource_changed"));
    });
    expect(world.instance(REG, successor)).toMatchObject({ relation: { holder: world.bob.session } });
  });

  it("hold the registration's lifecycle coordination through the write and its confirmation (D3-5)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    expect(world.holds).toEqual({ held: 0, released: 0, writesWhileHeld: [] });
    expect(await world.run("claim.renew", world.alice.context, { registrationId: REG, claimId })).toMatchObject({ ok: true });
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId })).toMatchObject({ ok: true });
    // One hold per operation, released exactly once, after its own store write.
    expect(world.holds).toEqual({ held: 2, released: 2, writesWhileHeld: ["renew", "release"] });
    const forced = await acquired(world, world.bob.context);
    expect(await world.run("claim.force_release", world.maria.context, { registrationId: REG, claimId: forced })).toMatchObject({ ok: true });
    expect(world.holds).toEqual({ held: 3, released: 3, writesWhileHeld: ["renew", "release", "forceRelease"] });
  });

  it("refuses before any write when the hold is refused, and answers after the fresh decision (D3-5)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    world.ports.hold = async () => { throw new OperationError("unavailable", "request_cancelled", { retry: "retry" }); };
    await writesNothing(world, async () => {
      expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId })).toMatchObject(refusal("unavailable", "request_cancelled"));
    });
    // Grants lost while waiting: the fresh decision of phase 3 answers, not the hold's own refusal.
    world.ports.hold = async () => { world.fixture.grants.revokeAll(world.alice.id); throw new OperationError("unavailable", "controller_closing"); };
    await writesNothing(world, async () => {
      expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId })).toMatchObject(MASKED);
    });
  });

  it("confirm only the store's own revision: a successor's acquisition and release before the confirmation is never confirmed (D3-5)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    // The store releases at revision 2; a successor then acquires (3) and releases (4) before the runner confirms.
    world.ports.release = request => {
      const answer = world.base.release(request);
      const row = world.store.rows.get(REG)!;
      row.revision += 2;
      return answer;
    };
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId }, "k-exact"))
      .toMatchObject(refusal("conflict", "transition_unconfirmed", "committed"));
    expect(world.idempotency.states()).toEqual(["unknown"]);
    // The same for an acquisition whose slot moved on before the confirmation.
    world.ports.release = request => world.base.release(request);
    world.ports.acquire = request => {
      const answer = world.base.acquire(request);
      const row = world.store.rows.get(REG)!;
      row.revision += 2;
      row.claim = { ...row.claim!, holder: request.holder };
      return answer;
    };
    expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }, "k-exact-acquire"))
      .toMatchObject(refusal("conflict", "transition_unconfirmed", "committed"));
  });

  it("report an unconfirmed transition as committed, and a retry as unknown (control 10)", async () => {
    const world = claimWorld();
    const claimId = await acquired(world, world.alice.context);
    // The store answers a release it did not write: the resolver still finds the instance.
    world.ports.release = request => ({ kind: "released", registrationId: request.registrationId, claimId: request.claimId, version: 2 });
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId }, "k-unconfirmed"))
      .toMatchObject(refusal("conflict", "transition_unconfirmed", "committed"));
    expect(world.idempotency.states()).toEqual(["unknown"]);
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId }, "k-unconfirmed"))
      .toMatchObject(refusal("outcome_unknown", "previous_attempt_outcome_unknown", "unknown"));
    // A store refusal past the entry commit point is never a success either.
    world.ports.release = () => ({ kind: "another_holder" });
    expect(await world.run("claim.release", world.alice.context, { registrationId: REG, claimId })).toMatchObject(refusal("outcome_unknown", "claim_store_disagreed", "unknown"));
  });
});

describe("claims: authority that changes between preparation and admission", () => {
  it("refuses with the permission denial when the grant is lost but the project stays visible, and releases the preparation (control 8)", async () => {
    const world = claimWorld();
    world.hooks.prepare = () => { world.fixture.grants.revokeAll(world.alice.id); world.operatorOn(world.alice.id, "reader"); };
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH })).toMatchObject(refusal("forbidden", "permission_denied"));
    });
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
  });

  it("masks the refusal when visibility is lost too", async () => {
    const world = claimWorld();
    world.hooks.prepare = () => { world.fixture.grants.revokeAll(world.alice.id); };
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH })).toMatchObject(MASKED);
    });
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
  });

  it("refuses a credential revoked while the acquisition waits (control 7)", async () => {
    const world = claimWorld();
    world.hooks.prepare = () => { world.fixture.verifier.revoke("provider_session", world.alice.credentialId); };
    await writesNothing(world, async () => {
      expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH }))
        .toMatchObject(refusal("unauthenticated", "credential_no_longer_valid"));
    });
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
  });

  it("refuses a claim taken by another session while the acquisition waits", async () => {
    const world = claimWorld();
    world.hooks.prepare = () => {
      world.hooks.prepare = undefined;
      world.store.acquire({ registrationId: REG, claimId: UNKNOWN_CLAIM, worktreePath: PATH, reason: null, holder: world.bob.session, ttlMs: MINUTE, now: NOW });
    };
    const before = world.store.writes.length;
    expect(await world.run("claim.acquire", world.alice.context, { registrationId: REG, worktreePath: PATH })).toMatchObject(refusal("claim_held", "claim_held_by_another_session"));
    expect(world.store.writes.slice(before)).toEqual(["acquire"]);
    expect(world.slot()).toMatchObject({ relation: { holder: world.bob.session } });
    expect(world.leases).toEqual({ prepared: 1, released: 1 });
  });
});

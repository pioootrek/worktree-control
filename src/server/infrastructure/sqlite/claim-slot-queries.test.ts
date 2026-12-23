import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import type { KnowledgeProject } from "@/shared/contracts/knowledge";
import { unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import {
  CLAIM_ACQUIRER_PREFIX, CLAIM_EXPIRY_ACTOR, CLAIM_TTL_MAX_MS, CLAIM_TTL_MIN_MS, ClaimSlotQueries, type ClaimAcquireInput, type ClaimHolder,
} from "./claim-slot-queries";
import { CLAIM_AUDIT_LIMIT, claimCutoverChecksum } from "./claim-cutover-migration";
import { rewindClaimSlots } from "./fixtures/schema-rewind";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { ProjectCreationQueries, type NewRegistration } from "./project-creation-queries";
import { CLAIM_SLOT_MAX_INSTANT, releaseClaimSlots } from "./registration-claim-slot-migration";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt } from "./security-coverage";
import { SqliteStateStore } from "./sqlite-state-store";

/**
 * D3-4a storage: the claim slot queries over fresh databases at the supported
 * schema with the no-op fence observer (covered writes pass every trigger,
 * and each covered row still moves the checkpoint, so an unchanged epoch shows
 * that nothing covered was written). The clock is manual: every `now` is a
 * number the test passes. Synthetic IDs, paths and holders only; the schema
 * itself is tested in registration-claim-slot-migration.test.ts.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

const AT = "2026-12-22T00:00:00.000Z";
const ACTOR = "admin-account-1";
const T = 1_766_000_000_000;
const TTL = 60_000;
const SESSION_A = "e0000000-0000-4000-8000-00000000000a";
const SESSION_B = "e0000000-0000-4000-8000-00000000000b";
const AGENT_TOKEN = "abcdef0123456789-0123456789abcdef-01";

const projectOf = (id: string): KnowledgeProject => ({ id, name: `Project ${id}`, status: "active", revision: 1, createdAt: AT, updatedAt: AT });
const registrationOf = (id: string, port: number): NewRegistration => ({
  id, name: `Registration ${id}`, repositoryPath: `/synthetic/${id}`, selectedWorktreePath: `/synthetic/${id}-worktree`, port,
  launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js"],
});
/** A sibling registration under `parent`, through every table trigger. */
const sibling = (database: Database.Database, id: string, port: number, parent: string) => database.prepare(`INSERT INTO projects(id,name,repository_path,port,launch_preset,
  executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at,parent_project_id) VALUES(?,?,?,?,'node','node','[]','/',45000,?,?,?)`)
  .run(id, `Registration ${id}`, `/synthetic/${id}`, port, AT, AT, parent);

/** `reg-a` and its sibling `reg-b` under project alpha, and the queries over that connection. */
function world() {
  const database = unmanagedFixtureDatabase();
  databases.push(database);
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, SUPPORTED_SCHEMA_VERSION); });
  database.pragma("foreign_keys = ON");
  new ProjectCreationQueries(database).create(projectOf("alpha"), registrationOf("reg-a", 4100), ACTOR);
  sibling(database, "reg-b", 4101, "alpha");
  return { database, queries: new ClaimSlotQueries(database) };
}

let sequence = 0;
/** A fresh canonical claim ID. */
const claimId = () => `d0000000-0000-4000-8000-${(++sequence).toString(16).padStart(12, "0")}`;
const agent = (id = SESSION_A): ClaimHolder => ({ id, generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: AGENT_TOKEN, generation: 3 } });
const operator = (id = SESSION_B): ClaimHolder => ({
  id, generation: 2, binding: { kind: "local_operator", installationId: "b".repeat(64), actor: "operator", via: "unix", mode: "token", policyGeneration: 4 },
});
const A = agent(), B = operator();
const acquisition = (now: number, holder: ClaimHolder = A, overrides: Partial<ClaimAcquireInput> = {}): ClaimAcquireInput => ({
  registrationId: "reg-a", claimId: claimId(), worktreePath: "/synthetic/reg-a-worktree", reason: null, holder, ttlMs: TTL, now, ...overrides,
});

type Row = Record<string, unknown>;
const slot = (database: Database.Database, id = "reg-a") => database.prepare("SELECT * FROM registration_claim_slots WHERE registration_id=?").get(id) as Row | undefined;
const audits = (database: Database.Database, id = "reg-a") => (database.prepare("SELECT event_type,actor,details_json,created_at FROM audit_events WHERE project_id=? AND event_type LIKE 'claim.%' ORDER BY id")
  .all(id) as Array<{ event_type: string; actor: string; details_json: string; created_at: string }>).map(row => ({ ...row, details_json: JSON.parse(row.details_json) as unknown }));
/** Everything a claim write could change. */
const snapshot = (database: Database.Database) => ({
  slots: database.prepare("SELECT * FROM registration_claim_slots ORDER BY registration_id").all(),
  clock: database.prepare("SELECT * FROM registration_claim_observations ORDER BY registration_id").all(),
  floor: database.prepare("SELECT * FROM registration_claim_floor").all(),
  audits: database.prepare("SELECT * FROM audit_events ORDER BY id").all(),
  reservations: database.prepare("SELECT * FROM reservations ORDER BY rowid").all(),
  epoch: database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get(),
});
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return `${(error as Error).name}: ${(error as Error).message}`; } return "accepted"; };

describe("claim slot queries", () => {
  it("reads a missing registration as null, a registration without a slot as version 0, and an unknown or non-canonical claim ID as null", () => {
    const { queries } = world();
    expect(queries.readSlot("reg-missing", T)).toBeNull();
    expect(queries.readSlot("reg-a", T)).toEqual({ registrationId: "reg-a", version: 0, claim: null, legacyOccupied: false });
    expect(Object.isFrozen(queries.readSlot("reg-a", T))).toBe(true);
    expect(queries.readClaim(claimId(), T)).toBeNull();
    expect(queries.readClaim("not-a-claim", T)).toBeNull();
    expect(queries.readClaim(claimId().toUpperCase(), T)).toBeNull();
    expect(queries.readClaim("d0000000-0000-1000-8000-000000000001", T)).toBeNull();
    expect(refusal(() => queries.readSlot("reg-a", CLAIM_SLOT_MAX_INSTANT + 1))).toBe("TypeError: Invalid claim slot time.");
    expect(refusal(() => queries.readSlot("reg-a", -1))).toBe("TypeError: Invalid claim slot time.");
    expect(refusal(() => queries.readSlot("reg-a", T + 0.5))).toBe("TypeError: Invalid claim slot time.");
    expect(refusal(() => queries.readClaim(7 as unknown as string, T))).toBe("TypeError: Invalid claim slot claim.");
  });

  it("acquires a registration at version 1, stores the holder by value, audits it, and is live until exactly its expiry", () => {
    const { database, queries } = world();
    const input = acquisition(T, A, { reason: "fixture work" });
    const result = queries.acquire(input);
    const claim = { claimId: input.claimId, registrationId: "reg-a", worktreePath: "/synthetic/reg-a-worktree", expiresAt: T + TTL, holder: A, version: 1 };
    expect(result).toEqual({ outcome: "acquired", claim });
    expect(slot(database)).toEqual({
      registration_id: "reg-a", revision: 1, changed_at: T, claim_id: input.claimId, worktree_path: "/synthetic/reg-a-worktree", reason: "fixture work",
      acquired_at: T, renewed_at: T, expires_at: T + TTL, holder_session_id: SESSION_A, holder_session_generation: 1, holder_path: "agent_token",
      holder_credential_id: AGENT_TOKEN, holder_credential_generation: 3, holder_installation_id: null, holder_mode: null, holder_policy_generation: null,
    });
    // The audit names the claim, never the binding, a credential or the reason.
    expect(audits(database)).toEqual([{ event_type: "claim.acquired", actor: `${CLAIM_ACQUIRER_PREFIX}${SESSION_A}`,
      details_json: { claimId: input.claimId, worktreePath: "/synthetic/reg-a-worktree", expiresAt: T + TTL, version: 1 }, created_at: new Date(T).toISOString() }]);
    expect(JSON.stringify(audits(database))).not.toMatch(new RegExp(`${AGENT_TOKEN}|fixture work|agent_token`));
    // The exact boundary: live one millisecond before the expiry, not at it; the elapsed version is revision + 1.
    expect(queries.readSlot("reg-a", T + TTL - 1)).toEqual({ registrationId: "reg-a", version: 1, claim, legacyOccupied: false });
    expect(queries.readClaim(input.claimId, T + TTL - 1)).toEqual(claim);
    expect(queries.readSlot("reg-a", T + TTL)).toEqual({ registrationId: "reg-a", version: 2, claim: null, legacyOccupied: false });
    expect(queries.readClaim(input.claimId, T + TTL)).toBeNull();
    // The first elapsed read persists the expiry floor without changing the slot.
    expect(slot(database)!.revision).toBe(1);
    // The operator's binding is stored as its installation, mode and policy generation.
    const operatorClaim = queries.acquire(acquisition(T, B, { registrationId: "reg-b", worktreePath: "/synthetic/reg-b-worktree" }));
    expect(operatorClaim).toMatchObject({ outcome: "acquired", claim: { registrationId: "reg-b", holder: B, version: 1 } });
    expect(slot(database, "reg-b")).toMatchObject({ holder_path: "operator_unix", holder_credential_id: null, holder_credential_generation: null,
      holder_installation_id: "b".repeat(64), holder_mode: "token", holder_policy_generation: 4 });
  });

  it("keeps the version through renewals and advances it once per expiry and acquisition: acquire, renew, expire, acquire", () => {
    const { database, queries } = world();
    const first = acquisition(T);
    expect(queries.acquire(first)).toMatchObject({ outcome: "acquired", claim: { version: 1, expiresAt: T + TTL } });
    // A renewal moves the renewal time and the expiry, never earlier, and keeps the version.
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: T + 10_000 }))
      .toEqual({ outcome: "renewed", claim: expect.objectContaining({ claimId: first.claimId, version: 1, expiresAt: T + 10_000 + TTL }) });
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: CLAIM_TTL_MIN_MS, now: T + 20_000 }))
      .toEqual({ outcome: "renewed", claim: expect.objectContaining({ version: 1, expiresAt: T + 10_000 + TTL }) });
    expect(slot(database)).toMatchObject({ revision: 1, changed_at: T + 20_000, renewed_at: T + 20_000, acquired_at: T, expires_at: T + 10_000 + TTL });
    // Renewals are not audited.
    expect(audits(database).map(row => row.event_type)).toEqual(["claim.acquired"]);
    const expiry = T + 10_000 + TTL;
    expect(queries.readSlot("reg-a", expiry)).toEqual({ registrationId: "reg-a", version: 2, claim: null, legacyOccupied: false });
    // A renewal at the expiry is too late: the elapsed claim is collected at its elapsed version, audited as an expiry.
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: expiry })).toEqual({ outcome: "not_live" });
    expect(slot(database)).toMatchObject({ revision: 2, changed_at: expiry, claim_id: null, holder_session_id: null });
    expect(queries.readSlot("reg-a", expiry)).toEqual({ registrationId: "reg-a", version: 2, claim: null, legacyOccupied: false });
    const second = acquisition(expiry + 1);
    expect(queries.acquire(second)).toMatchObject({ outcome: "acquired", claim: { claimId: second.claimId, version: 3 } });
    expect(audits(database).map(row => [row.event_type, row.actor, row.details_json])).toEqual([
      ["claim.acquired", `${CLAIM_ACQUIRER_PREFIX}${SESSION_A}`, { claimId: first.claimId, worktreePath: "/synthetic/reg-a-worktree", expiresAt: T + TTL, version: 1 }],
      ["claim.expired", CLAIM_EXPIRY_ACTOR, { claimId: first.claimId, version: 2 }],
      ["claim.acquired", `${CLAIM_ACQUIRER_PREFIX}${SESSION_A}`, { claimId: second.claimId, worktreePath: "/synthetic/reg-a-worktree", expiresAt: expiry + 1 + TTL, version: 3 }],
    ]);
    // An acquisition over an elapsed claim that was never collected collects it in the same transaction.
    const third = acquisition(expiry + 1 + TTL, B);
    expect(queries.acquire(third)).toMatchObject({ outcome: "acquired", claim: { claimId: third.claimId, holder: B, version: 5 } });
    expect(audits(database).slice(-2).map(row => [row.event_type, row.details_json])).toEqual([
      ["claim.expired", { claimId: second.claimId, version: 4 }],
      ["claim.acquired", { claimId: third.claimId, worktreePath: "/synthetic/reg-a-worktree", expiresAt: expiry + 1 + 2 * TTL, version: 5 }],
    ]);
  });

  it("advances the version once per release: acquire, release, acquire", () => {
    const { database, queries } = world();
    const first = acquisition(T);
    queries.acquire(first);
    expect(queries.release({ registrationId: "reg-a", claimId: first.claimId, holder: A, now: T + 5, by: "agent:fixture" }))
      .toEqual({ outcome: "released", registrationId: "reg-a", claimId: first.claimId, version: 2 });
    expect(slot(database)).toMatchObject({ revision: 2, changed_at: T + 5, claim_id: null, worktree_path: null, reason: null, expires_at: null, holder_path: null });
    expect(queries.readSlot("reg-a", T + 5)).toEqual({ registrationId: "reg-a", version: 2, claim: null, legacyOccupied: false });
    expect(queries.readClaim(first.claimId, T + 5)).toBeNull();
    // The released claim stays released.
    expect(queries.release({ registrationId: "reg-a", claimId: first.claimId, holder: A, now: T + 6, by: "agent:fixture" })).toEqual({ outcome: "not_live" });
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: T + 6 })).toEqual({ outcome: "not_live" });
    const second = acquisition(T + 6);
    expect(queries.acquire(second)).toMatchObject({ outcome: "acquired", claim: { claimId: second.claimId, version: 3 } });
    expect(audits(database).map(row => [row.event_type, row.actor, row.details_json])).toEqual([
      ["claim.acquired", `${CLAIM_ACQUIRER_PREFIX}${SESSION_A}`, { claimId: first.claimId, worktreePath: "/synthetic/reg-a-worktree", expiresAt: T + TTL, version: 1 }],
      ["claim.released", "agent:fixture", { claimId: first.claimId, version: 2 }],
      ["claim.acquired", `${CLAIM_ACQUIRER_PREFIX}${SESSION_A}`, { claimId: second.claimId, worktreePath: "/synthetic/reg-a-worktree", expiresAt: T + 6 + TTL, version: 3 }],
    ]);
  });

  it("answers a second acquisition by the same session with its live claim and writes nothing", () => {
    const { database, queries } = world();
    const first = acquisition(T);
    const { claim } = queries.acquire(first) as { claim: unknown };
    const before = snapshot(database);
    expect(queries.acquire(acquisition(T + 1000, agent()))).toEqual({ outcome: "held_by_same_session", claim });
    expect(snapshot(database)).toEqual(before);
  });

  it("refuses another session's acquisition, renewal and release without a write, and lets a forced release end the claim", () => {
    const { database, queries } = world();
    const first = acquisition(T);
    queries.acquire(first);
    const before = snapshot(database);
    expect(queries.acquire(acquisition(T + 1, B))).toEqual({ outcome: "held_by_another", version: 1 });
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: B, ttlMs: TTL, now: T + 1 })).toEqual({ outcome: "another_holder" });
    expect(queries.release({ registrationId: "reg-a", claimId: first.claimId, holder: B, now: T + 1, by: "operator" })).toEqual({ outcome: "another_holder" });
    expect(snapshot(database)).toEqual(before);
    expect(queries.forceRelease({ registrationId: "reg-a", claimId: first.claimId, now: T + 2, by: "human:admin-1" }))
      .toEqual({ outcome: "released", registrationId: "reg-a", claimId: first.claimId, version: 2 });
    expect(audits(database).at(-1)).toMatchObject({ event_type: "claim.force_released", actor: "human:admin-1", details_json: { claimId: first.claimId, version: 2 } });
    expect(queries.forceRelease({ registrationId: "reg-a", claimId: first.claimId, now: T + 3, by: "human:admin-1" })).toEqual({ outcome: "not_live" });
    expect(queries.acquire(acquisition(T + 3, B))).toMatchObject({ outcome: "acquired", claim: { holder: B, version: 3 } });
  });

  it("treats a holder that differs in one fact only (generation or any binding field) as another session", () => {
    const credential = A.binding as Extract<ClaimHolder["binding"], { kind: "credential" }>;
    const local = B.binding as Extract<ClaimHolder["binding"], { kind: "local_operator" }>;
    const variants: Array<[string, ClaimHolder, ClaimHolder]> = [
      ["the session ID", A, { ...A, id: SESSION_B }],
      ["the session generation", A, { ...A, generation: 2 }],
      ["the credential generation", A, { ...A, binding: { ...credential, generation: 4 } }],
      ["the credential ID", A, { ...A, binding: { ...credential, credentialId: "abcdef0123456789-0123456789abcdef-02" } }],
      ["the credential path", A, { ...A, binding: { ...credential, path: "provider_session" } }],
      ["the binding kind", A, { id: A.id, generation: A.generation, binding: local }],
      ["the operator's mode", B, { ...B, binding: { ...local, mode: "open" } }],
      ["the operator's policy generation", B, { ...B, binding: { ...local, policyGeneration: 5 } }],
      ["the operator's installation", B, { ...B, binding: { ...local, installationId: "c".repeat(64) } }],
    ];
    for (const [name, holder, other] of variants) {
      const { database, queries } = world();
      const first = acquisition(T, holder);
      expect(queries.acquire(first).outcome, name).toBe("acquired");
      const before = snapshot(database);
      expect(queries.acquire(acquisition(T + 1, other)), name).toEqual({ outcome: "held_by_another", version: 1 });
      expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: other, ttlMs: TTL, now: T + 1 }), name).toEqual({ outcome: "another_holder" });
      expect(queries.release({ registrationId: "reg-a", claimId: first.claimId, holder: other, now: T + 1, by: "fixture" }), name).toEqual({ outcome: "another_holder" });
      expect(snapshot(database), name).toEqual(before);
      // An equal copy (not the same object) is the same holder.
      expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: structuredClone(holder), ttlMs: TTL, now: T + 2 }).outcome, name).toBe("renewed");
    }
  });

  it("keeps sibling registrations apart: a claim ID answers only on its own registration", () => {
    const { database, queries } = world();
    const onA = acquisition(T), onB = acquisition(T, A, { registrationId: "reg-b", worktreePath: "/synthetic/reg-b-worktree" });
    expect(queries.acquire(onA)).toMatchObject({ outcome: "acquired", claim: { registrationId: "reg-a", version: 1 } });
    // The same session holds both siblings at once, each at its own version.
    expect(queries.acquire(onB)).toMatchObject({ outcome: "acquired", claim: { registrationId: "reg-b", version: 1 } });
    queries.release({ registrationId: "reg-b", claimId: onB.claimId, holder: A, now: T + 1, by: "fixture" });
    const before = snapshot(database);
    // reg-a's claim ID through reg-b (empty) and reg-b's released ID through reg-a (live with another ID) are not live.
    expect(queries.renew({ registrationId: "reg-b", claimId: onA.claimId, holder: A, ttlMs: TTL, now: T + 2 })).toEqual({ outcome: "not_live" });
    expect(queries.release({ registrationId: "reg-b", claimId: onA.claimId, holder: A, now: T + 2, by: "fixture" })).toEqual({ outcome: "not_live" });
    expect(queries.forceRelease({ registrationId: "reg-b", claimId: onA.claimId, now: T + 2, by: "human:admin-1" })).toEqual({ outcome: "not_live" });
    expect(queries.renew({ registrationId: "reg-a", claimId: onB.claimId, holder: A, ttlMs: TTL, now: T + 2 })).toEqual({ outcome: "not_live" });
    expect(queries.forceRelease({ registrationId: "reg-a", claimId: onB.claimId, now: T + 2, by: "human:admin-1" })).toEqual({ outcome: "not_live" });
    expect(queries.renew({ registrationId: "reg-missing", claimId: onA.claimId, holder: A, ttlMs: TTL, now: T + 2 })).toEqual({ outcome: "not_live" });
    expect(snapshot(database)).toEqual(before);
    expect(queries.readClaim(onA.claimId, T + 2)).toMatchObject({ registrationId: "reg-a", version: 1 });
    expect(queries.readSlot("reg-b", T + 2)).toEqual({ registrationId: "reg-b", version: 2, claim: null, legacyOccupied: false });
    expect(queries.acquire(acquisition(T, A, { registrationId: "reg-missing" }))).toEqual({ outcome: "registration_missing" });
  });

  it("never lets a stale claim ID act on the claim that replaced it, after a release or an expiry", () => {
    const { database, queries } = world();
    const stale = acquisition(T);
    queries.acquire(stale);
    queries.release({ registrationId: "reg-a", claimId: stale.claimId, holder: A, now: T + 1, by: "fixture" });
    const current = acquisition(T + 2, B);
    expect(queries.acquire(current)).toMatchObject({ outcome: "acquired", claim: { version: 3 } });
    const before = snapshot(database);
    expect(queries.renew({ registrationId: "reg-a", claimId: stale.claimId, holder: A, ttlMs: TTL, now: T + 3 })).toEqual({ outcome: "not_live" });
    expect(queries.release({ registrationId: "reg-a", claimId: stale.claimId, holder: A, now: T + 3, by: "fixture" })).toEqual({ outcome: "not_live" });
    // The stale ID with the current holder, and a forced release by the stale ID, do not reach it either.
    expect(queries.release({ registrationId: "reg-a", claimId: stale.claimId, holder: B, now: T + 3, by: "fixture" })).toEqual({ outcome: "not_live" });
    expect(queries.forceRelease({ registrationId: "reg-a", claimId: stale.claimId, now: T + 3, by: "human:admin-1" })).toEqual({ outcome: "not_live" });
    expect(snapshot(database)).toEqual(before);
    expect(queries.readClaim(current.claimId, T + 3)).toMatchObject({ holder: B, version: 3 });
    // After an expiry handoff: B's claim elapses, A acquires, B's ID is not live.
    const handoff = acquisition(T + 2 + TTL, A);
    expect(queries.acquire(handoff)).toMatchObject({ outcome: "acquired", claim: { version: 5 } });
    expect(queries.renew({ registrationId: "reg-a", claimId: current.claimId, holder: B, ttlMs: TTL, now: T + 3 + TTL })).toEqual({ outcome: "not_live" });
    expect(queries.readClaim(handoff.claimId, T + 3 + TTL)).toMatchObject({ holder: A, version: 5 });
  });

  it("refuses a write earlier than the slot's last write as a clock reversal, distinct from not live, and writes nothing", () => {
    const { database, queries } = world();
    const first = acquisition(T);
    queries.acquire(first);
    queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: T + 10 });
    const before = snapshot(database);
    const reversal = { outcome: "clock_reversal" };
    expect(queries.acquire(acquisition(T + 9, B))).toEqual(reversal);
    expect(queries.acquire(acquisition(T + 9, A))).toEqual(reversal);
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: T + 9 })).toEqual(reversal);
    expect(queries.release({ registrationId: "reg-a", claimId: first.claimId, holder: A, now: T + 9, by: "fixture" })).toEqual(reversal);
    expect(queries.forceRelease({ registrationId: "reg-a", claimId: first.claimId, now: T + 9, by: "human:admin-1" })).toEqual(reversal);
    // Before any claim-ID or holder check: an unknown ID and another holder also answer the reversal.
    expect(queries.renew({ registrationId: "reg-a", claimId: claimId(), holder: B, ttlMs: TTL, now: T + 9 })).toEqual(reversal);
    expect(snapshot(database)).toEqual(before);
    // At the last write itself the clock has not gone back.
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: T + 10 }).outcome).toBe("renewed");
    // An empty slot records its release time: an acquisition before it is a reversal too.
    queries.release({ registrationId: "reg-a", claimId: first.claimId, holder: A, now: T + 20, by: "fixture" });
    const released = snapshot(database);
    expect(queries.acquire(acquisition(T + 19, B))).toEqual(reversal);
    expect(snapshot(database)).toEqual(released);
    expect(queries.acquire(acquisition(T + 20, B)).outcome).toBe("acquired");
  });

  it("refuses clock rollback on every live lookup, recording only the first expiry", () => {
    const { database, queries } = world();
    const first = acquisition(T), expiry = T + TTL;
    queries.acquire(first);
    const original = snapshot(database);
    expect(queries.readSlot("reg-a", expiry - 1)?.claim?.claimId).toBe(first.claimId);
    expect(() => new ClaimSlotQueries(database).readClaim(first.claimId, expiry - 2)).toThrow("clock reversal");
    expect(snapshot(database)).toEqual(original);
    expect(queries.readClaim(first.claimId, expiry)).toBeNull();
    const elapsed = snapshot(database);
    expect(elapsed.clock).toEqual([{ registration_id: "reg-a", observed_at: expiry }]);
    expect(queries.readSlot("reg-a", expiry + 1)).toMatchObject({ version: 2, claim: null });
    expect(() => queries.readSlot("reg-a", expiry - 1)).toThrow("clock reversal");
    expect(() => queries.readClaim(first.claimId, expiry - 1)).toThrow("clock reversal");
    expect(queries.renew({ ...first, now: expiry - 1 })).toEqual({ outcome: "clock_reversal" });
    expect(queries.acquire(acquisition(expiry - 1, B))).toEqual({ outcome: "clock_reversal" });
    expect(snapshot(database)).toEqual(elapsed);
    expect(queries.acquire(acquisition(expiry, B))).toMatchObject({ outcome: "acquired", claim: { version: 3 } });
  });

  it("accepts a time to live from 30 000 to 1 800 000 milliseconds and refuses anything else, and every malformed input, before a write", () => {
    const { database, queries } = world();
    expect(CLAIM_TTL_MIN_MS).toBe(30_000);
    expect(CLAIM_TTL_MAX_MS).toBe(1_800_000);
    const before = snapshot(database);
    for (const ttlMs of [CLAIM_TTL_MIN_MS - 1, CLAIM_TTL_MAX_MS + 1, 45_000.5, 0, -30_000, Number.NaN]) {
      expect(refusal(() => queries.acquire(acquisition(T, A, { ttlMs }))), String(ttlMs)).toBe("TypeError: Invalid claim slot time to live.");
    }
    const invalid: Array<[string, Partial<ClaimAcquireInput>, string]> = [
      ["an upper-case claim ID", { claimId: claimId().toUpperCase() }, "claim"],
      ["a claim ID of version 1", { claimId: "d0000000-0000-1000-8000-000000000001" }, "claim"],
      ["a claim ID of variant c", { claimId: "d0000000-0000-4000-c000-000000000001" }, "claim"],
      ["an empty worktree", { worktreePath: "" }, "worktree"],
      ["a relative worktree", { worktreePath: "synthetic/reg-a-worktree" }, "worktree"],
      ["a C1 control in the worktree", { worktreePath: "/synthetic/\u0085" }, "worktree"],
      ["a tab in the reason", { reason: "fixture\twork" }, "reason"],
      ["a reason with a leading no-break space", { reason: "\u00a0reason" }, "reason"],
      ["a worktree of 2049 characters", { worktreePath: `/${"w".repeat(2048)}` }, "worktree"],
      ["a NUL in the worktree", { worktreePath: "/synthetic/\0" }, "worktree"],
      ["an untrimmed reason", { reason: " reason" }, "reason"],
      ["a reason of 241 characters", { reason: "r".repeat(241) }, "reason"],
      ["an empty reason", { reason: "" }, "reason"],
      ["a holder session that is not a UUID", { holder: { ...A, id: "session" } }, "holder session"],
      ["holder generation 0", { holder: { ...A, generation: 0 } }, "holder generation"],
      ["an agent credential of another grammar", { holder: { ...A, binding: { kind: "credential", path: "agent_token", credentialId: "AGENT", generation: 1 } } }, "holder credential"],
      ["an unknown credential path", { holder: { ...A, binding: { kind: "credential", path: "worker_token" as "agent_token", credentialId: AGENT_TOKEN, generation: 1 } } }, "holder path"],
      ["an operator in an unknown mode", { holder: { ...B, binding: { ...(B.binding as Extract<ClaimHolder["binding"], { kind: "local_operator" }>), mode: "legacy" as "open" } } }, "holder mode"],
      ["a negative time", { now: -1 }, "time"],
      ["a time after the domain's end", { now: CLAIM_SLOT_MAX_INSTANT + 1 }, "time"],
      ["an expiry past the domain's end", { now: CLAIM_SLOT_MAX_INSTANT - TTL + 1 }, "expiry"],
      ["a registration ID with a space", { registrationId: "reg a1" }, "registration"],
      ["a registration ID with a leading separator", { registrationId: "-reg-a1" }, "registration"],
      ["a registration ID of 161 characters", { registrationId: `r${"a".repeat(160)}` }, "registration"],
    ];
    for (const [name, overrides, what] of invalid) {
      expect(refusal(() => queries.acquire(acquisition(T, A, overrides))), name).toBe(`TypeError: Invalid claim slot ${what}.`);
    }
    expect(snapshot(database)).toEqual(before);
    // Both bounds themselves are accepted, for an acquisition and a renewal.
    const shortest = acquisition(T, A, { ttlMs: CLAIM_TTL_MIN_MS });
    expect(queries.acquire(shortest)).toMatchObject({ outcome: "acquired", claim: { expiresAt: T + CLAIM_TTL_MIN_MS } });
    expect(queries.renew({ registrationId: "reg-a", claimId: shortest.claimId, holder: A, ttlMs: CLAIM_TTL_MAX_MS, now: T + 1 }))
      .toMatchObject({ outcome: "renewed", claim: { expiresAt: T + 1 + CLAIM_TTL_MAX_MS } });
    expect(refusal(() => queries.renew({ registrationId: "reg-a", claimId: shortest.claimId, holder: A, ttlMs: CLAIM_TTL_MAX_MS + 1, now: T + 2 })))
      .toBe("TypeError: Invalid claim slot time to live.");
    expect(queries.acquire(acquisition(T, A, { registrationId: "reg-b", worktreePath: "/synthetic/reg-b-worktree", ttlMs: CLAIM_TTL_MAX_MS })))
      .toMatchObject({ outcome: "acquired", claim: { expiresAt: T + CLAIM_TTL_MAX_MS } });
    expect(refusal(() => queries.release({ registrationId: "reg-a", claimId: shortest.claimId, holder: A, now: T + 3, by: "x".repeat(201) }))).toBe("TypeError: Invalid claim slot actor.");
  });

  it("works at every instant of the one time domain up to its last, and refuses only a new expiry past it, writing nothing", () => {
    // LATE + 1 is the first instant past the earlier sample ceiling; a claim acquired at LATE for the longest TTL expires at END.
    const END = CLAIM_SLOT_MAX_INSTANT, LATE = END - CLAIM_TTL_MAX_MS;
    const { database, queries } = world();
    const onB = acquisition(LATE, A, { registrationId: "reg-b", worktreePath: "/synthetic/reg-b-worktree", ttlMs: CLAIM_TTL_MAX_MS });
    expect(queries.acquire(onB)).toMatchObject({ outcome: "acquired", claim: { expiresAt: END } });
    // The maintenance release at LATE + 1 clears the live claim.
    expect(releaseClaimSlots(database, LATE + 1)).toBe(1);
    expect(slot(database, "reg-b")).toMatchObject({ revision: 2, changed_at: LATE + 1, claim_id: null });
    // An acquisition whose expiry would pass END is refused before its transaction; landing on END is accepted.
    let before = snapshot(database);
    expect(refusal(() => queries.acquire(acquisition(LATE + 1, A, { ttlMs: CLAIM_TTL_MAX_MS })))).toBe("TypeError: Invalid claim slot expiry.");
    expect(snapshot(database)).toEqual(before);
    const first = acquisition(LATE, A, { ttlMs: CLAIM_TTL_MAX_MS });
    expect(queries.acquire(first)).toMatchObject({ outcome: "acquired", claim: { claimId: first.claimId, expiresAt: END } });
    // A renewal whose now + ttl passes END is refused even though the kept expiry fits; one landing on END is accepted.
    before = snapshot(database);
    expect(refusal(() => queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: CLAIM_TTL_MIN_MS, now: END - CLAIM_TTL_MIN_MS + 1 })))
      .toBe("TypeError: Invalid claim slot expiry.");
    expect(snapshot(database)).toEqual(before);
    expect(queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: CLAIM_TTL_MIN_MS, now: END - CLAIM_TTL_MIN_MS }))
      .toMatchObject({ outcome: "renewed", claim: { expiresAt: END } });
    // Reads: live at END - 1, elapsed at END, out of the domain after it.
    expect(queries.readClaim(first.claimId, END - 1)).toMatchObject({ claimId: first.claimId, expiresAt: END });
    expect(queries.readSlot("reg-a", END)).toEqual({ registrationId: "reg-a", version: 2, claim: null, legacyOccupied: false });
    expect(queries.readClaim(first.claimId, END)).toBeNull();
    expect(refusal(() => queries.readSlot("reg-a", END + 1))).toBe("TypeError: Invalid claim slot time.");
    // The maintenance release accepts END itself and nothing after it.
    expect(refusal(() => releaseClaimSlots(database, END + 1))).toBe("TypeError: Invalid claim slot release time.");
    expect(releaseClaimSlots(database, END)).toBe(1);
    expect(slot(database)).toMatchObject({ revision: 2, changed_at: END, claim_id: null });
  });

  it("releases, force-releases and collects a claim at LATE + 1 and at END, the domain's last instant", () => {
    const END = CLAIM_SLOT_MAX_INSTANT, LATE = END - CLAIM_TTL_MAX_MS;
    const { database, queries } = world();
    const onA = (now: number, ttlMs: number) => acquisition(now, A, { ttlMs });
    const onB = (now: number, ttlMs: number) => acquisition(now, A, { registrationId: "reg-b", worktreePath: "/synthetic/reg-b-worktree", ttlMs });
    let a = onA(LATE, CLAIM_TTL_MAX_MS), b = onB(LATE, CLAIM_TTL_MAX_MS);
    queries.acquire(a); queries.acquire(b);
    expect(queries.release({ registrationId: "reg-a", claimId: a.claimId, holder: A, now: LATE + 1, by: "fixture" })).toMatchObject({ outcome: "released", version: 2 });
    expect(queries.forceRelease({ registrationId: "reg-b", claimId: b.claimId, now: LATE + 1, by: "human:admin-1" })).toMatchObject({ outcome: "released", version: 2 });
    // Acquired again at LATE + 1, expiring exactly at END; at END both claims have elapsed, and each release collects its claim.
    a = onA(LATE + 1, CLAIM_TTL_MAX_MS - 1); b = onB(LATE + 1, CLAIM_TTL_MAX_MS - 1);
    expect(queries.acquire(a)).toMatchObject({ outcome: "acquired", claim: { expiresAt: END, version: 3 } });
    expect(queries.acquire(b)).toMatchObject({ outcome: "acquired", claim: { expiresAt: END, version: 3 } });
    expect(queries.release({ registrationId: "reg-a", claimId: a.claimId, holder: A, now: END, by: "fixture" })).toEqual({ outcome: "not_live" });
    expect(queries.forceRelease({ registrationId: "reg-b", claimId: b.claimId, now: END, by: "human:admin-1" })).toEqual({ outcome: "not_live" });
    for (const id of ["reg-a", "reg-b"]) {
      expect(slot(database, id), id).toMatchObject({ revision: 4, changed_at: END, claim_id: null });
      expect(audits(database, id).at(-1), id).toMatchObject({ event_type: "claim.expired", actor: CLAIM_EXPIRY_ACTOR, details_json: { version: 4 }, created_at: "9999-12-31T23:59:59.999Z" });
    }
  });

  it("gives a slot only to a registration ID in the operation contract's grammar, though a parent may have a wider one", () => {
    const { database, queries } = world();
    for (const [index, id] of ["reg a1", "-reg-a1", `r${"a".repeat(160)}`].entries()) {
      sibling(database, id, 4200 + index, "alpha");
      const before = snapshot(database);
      expect(refusal(() => queries.acquire(acquisition(T, A, { registrationId: id }))), id).toBe("TypeError: Invalid claim slot registration.");
      expect(refusal(() => queries.readSlot(id, T)), id).toBe("TypeError: Invalid claim slot registration.");
      expect(snapshot(database), id).toEqual(before);
    }
    // The longest valid ID round-trips through a write and both reads.
    const longest = `r${"a".repeat(159)}`;
    sibling(database, longest, 4210, "alpha");
    const claim = acquisition(T, A, { registrationId: longest });
    expect(queries.acquire(claim)).toMatchObject({ outcome: "acquired", claim: { registrationId: longest, version: 1 } });
    expect(queries.readSlot(longest, T)).toMatchObject({ registrationId: longest, version: 1, claim: { claimId: claim.claimId, registrationId: longest } });
    expect(queries.readClaim(claim.claimId, T)).toMatchObject({ registrationId: longest });
  });

  it("refuses to start a write inside an open transaction", () => {
    const { database, queries } = world();
    const message = "Error: Claim slot writes start outside a transaction.";
    database.transaction(() => {
      expect(refusal(() => queries.acquire(acquisition(T)))).toBe(message);
      expect(refusal(() => queries.forceRelease({ registrationId: "reg-a", claimId: claimId(), now: T, by: "human:admin-1" }))).toBe(message);
    })();
    expect(slot(database)).toBeUndefined();
  });

  it("refuses to read or write a malformed stored slot, which is never read as an empty one", () => {
    const corruptions: Array<[string, string]> = [
      ["an operator fact on a credential holder", "UPDATE registration_claim_slots SET holder_mode='open'"],
      ["an expiry past the longest TTL", "UPDATE registration_claim_slots SET expires_at=renewed_at+1800001"],
      ["an inactive slot that keeps its holder", "UPDATE registration_claim_slots SET claim_id=NULL,worktree_path=NULL,acquired_at=NULL,renewed_at=NULL,expires_at=NULL"],
      // Admitted by the CHECK (1025 code points) but 2049 UTF-16 code units: the queries cannot read it back.
      ["a worktree the queries cannot read back", `UPDATE registration_claim_slots SET worktree_path='/${"\u{1F600}".repeat(1024)}'`],
    ];
    for (const [name, sql] of corruptions) {
      const { database, queries } = world();
      const first = acquisition(T);
      queries.acquire(first);
      database.exec(`DROP TRIGGER registration_claim_slots_update; PRAGMA ignore_check_constraints=ON; ${sql}; PRAGMA ignore_check_constraints=OFF`);
      const before = snapshot(database);
      const message = "Error: Malformed stored claim slot.";
      expect(refusal(() => queries.readSlot("reg-a", T + 1)), name).toBe(message);
      expect(refusal(() => queries.acquire(acquisition(T + 1, B))), name).toBe(message);
      expect(refusal(() => queries.renew({ registrationId: "reg-a", claimId: first.claimId, holder: A, ttlMs: TTL, now: T + 1 })), name).toBe(message);
      expect(refusal(() => queries.forceRelease({ registrationId: "reg-a", claimId: first.claimId, now: T + 1, by: "human:admin-1" })), name).toBe(message);
      if (name !== "an inactive slot that keeps its holder") expect(refusal(() => queries.readClaim(first.claimId, T + 1)), name).toBe(message);
      expect(snapshot(database), name).toEqual(before);
    }
  });

  it("rewinds a populated schema 62 twice to exactly 59 and restores the observation fence on migration", () => {
    const { database, queries } = world();
    const checkSchema = (version: number) => {
      expect(inspectSchema(database, version)).toEqual({ version, fresh: false });
      const rows = database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as { name: string; sql: string }[];
      expect(new Map(rows.map(row => [row.name, row.sql]))).toEqual(new Map(schemaTriggersAt(version).map(row => [row.name, row.sql])));
    };
    const observeExpiry = () => {
      expect(queries.acquire(acquisition(T)).outcome).toBe("acquired");
      const before = snapshot(database);
      expect(queries.readSlot("reg-a", T + TTL)?.claim).toBeNull();
      const after = snapshot(database);
      expect(after.clock).toEqual([{ registration_id: "reg-a", observed_at: T + TTL }]);
      expect(after.epoch).not.toBe(before.epoch);
    };
    checkSchema(62);
    observeExpiry();
    rewindClaimSlots(database);
    rewindClaimSlots(database);
    checkSchema(59);
    initializeSchema(database, false, undefined, { target: 61 });
    checkSchema(61);
    observeExpiry();
  });

  it("retires every legacy issuer atomically, releases elapsed and unreleased rows, and keeps released history", () => {
    const database = unmanagedFixtureDatabase();
    databases.push(database);
    initializeSchema(database, true, undefined, { target: 60 });
    new ProjectCreationQueries(database).create(projectOf("alpha"), registrationOf("reg-a", 4100), ACTOR);
    sibling(database, "reg-b", 4101, "alpha");
    sibling(database, "reg-c", 4102, "alpha");
    sibling(database, "reg-d", 4103, "alpha");
    sibling(database, "reg-e", 4104, "alpha");
    database.exec(`INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at,released_at) VALUES
      ('human','reg-a','/a','human','fixture','then',NULL),('already','reg-a','/a','human','fixture','then','old');
      INSERT INTO remote_principals(id,kind,status) VALUES('human','human','active')`);
    for (const [label, provider, agent, year] of [["elapsed","reg-b","reg-c",2000],["live","reg-d","reg-e",2099]] as const) {
      const start = `${year}-01-01T00:00:00.000Z`, end = `${year}-01-01T00:15:00.000Z`;
      const id = `provider-${label}`, fingerprint = "c".repeat(64);
      database.prepare(`INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at,provider_bound,request_fingerprint)
        VALUES(?,?,'/provider','human','human:human',?,1,?)`).run(id, provider, start, fingerprint);
      database.prepare(`INSERT INTO human_runtime_leases VALUES(?,?,?,?,1,1,'["claims:manage"]',?,?,?,?)`)
        .run(id, "human", "a".repeat(64), "b".repeat(64), fingerprint, end, end, end);
      database.prepare(`INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at,expires_at,maximum_expires_at,token_hash,idempotency_key)
        VALUES(?,?,'/agent','agent','fixture',?,?,?,?,?)`).run(`agent-${label}`, agent, start, end, end, "d".repeat(64), label);
    }
    expect(() => initializeSchema(database, false, () => { throw new Error("late failure"); })).toThrow("late failure");
    expect(inspectSchema(database).version).toBe(60);
    expect(database.prepare("SELECT count(*) FROM reservations WHERE released_at IS NULL").pluck().get()).toBe(5);
    initializeSchema(database, false);
    expect(inspectSchema(database).version).toBe(62);
    expect(database.prepare("SELECT checksum FROM schema_migrations WHERE version=61").pluck().get()).toBe(claimCutoverChecksum);
    expect(database.prepare("SELECT count(*) FROM reservations WHERE released_at IS NULL").pluck().get()).toBe(0);
    expect(database.prepare("SELECT released_at FROM reservations WHERE id='already'").pluck().get()).toBe("old");
    const slots = new ClaimSlotQueries(database);
    expect(slots.acquire(acquisition(T))).toMatchObject({ outcome: "acquired" });
    expect(() => database.exec("UPDATE human_runtime_leases SET expires_at=maximum_expires_at")).toThrow("retired");
    expect(() => database.exec("UPDATE reservations SET released_at=NULL WHERE id='human'")).toThrow("retired");
    expect(() => database.exec(`INSERT OR REPLACE INTO reservations(id,project_id,worktree_path,kind,owner,created_at)
      VALUES('human','reg-a','/a','human','fixture','then')`)).toThrow("retired");
    expect(database.prepare("SELECT count(*) FROM reservations WHERE released_at IS NULL").pluck().get()).toBe(0);
  });

  it("pins the full session and version and switches placement atomically without renewing", () => {
    const { database, queries } = world();
    const input = acquisition(T);
    queries.acquire(input);
    const pin = { registrationId: "reg-a", claimId: input.claimId, holder: A, expectedVersion: 1, now: T + TTL - 1 };
    const move = { ...pin, by: ACTOR, worktreePath: "/synthetic/other" };
    const selected = () => database.prepare("SELECT selected_worktree_path FROM projects WHERE id='reg-a'").pluck().get();
    const before = snapshot(database);
    for (const change of [{ expectedVersion: 2 }, { claimId: claimId() }, { holder: null }, { holder: { ...A, generation: 2 } },
      { holder: { ...A, binding: { ...A.binding, generation: 4 } } }]) {
      expect(queries.recheck({ ...pin, ...change })).toBe(false);
      expect(queries.switchWorktree({ ...move, ...change })).toEqual({ outcome: "changed" });
    }
    expect(snapshot(database)).toEqual(before);
    database.exec("CREATE TRIGGER fail_switch BEFORE UPDATE OF selected_worktree_path ON projects BEGIN SELECT RAISE(ABORT,'selection failed'); END");
    expect(() => queries.switchWorktree(move)).toThrow("selection failed");
    expect(snapshot(database)).toEqual(before);
    expect(selected()).toBe(input.worktreePath);
    database.exec("DROP TRIGGER fail_switch");
    expect(queries.switchWorktree(move)).toMatchObject({ outcome: "switched", version: 2,
      claim: { claimId: input.claimId, holder: A, worktreePath: move.worktreePath, version: 2, expiresAt: T + TTL } });
    expect(selected()).toBe(move.worktreePath);
    expect(queries.recheck(pin)).toBe(false);
    expect(queries.recheck({ ...pin, expectedVersion: 2 })).toBe(true);
    expect(queries.switchWorktree({ ...move, expectedVersion: 2, now: T + TTL })).toEqual({ outcome: "changed" });
    expect(queries.switchWorktree({ ...move, expectedVersion: 3, claimId: null, holder: null, now: T + TTL }))
      .toEqual({ outcome: "switched", version: 3, claim: null });
    expect(queries.readSlot("reg-a", T + TTL)?.claim).toBeNull();
  });

  it("retains the live clock bound after a successor fails following collection", () => {
    const { database, queries } = world();
    const first = acquisition(T);
    queries.acquire(first);
    expect(queries.readSlot("reg-a", T + 10)?.claim?.claimId).toBe(first.claimId);
    database.exec(`CREATE TRIGGER fail_successor BEFORE INSERT ON audit_events WHEN NEW.event_type='claim.acquired'
      BEGIN SELECT RAISE(ABORT,'audit failed'); END`);
    const before = snapshot(database);
    expect(() => queries.acquire(acquisition(T + TTL, B))).toThrow("audit failed");
    expect(snapshot(database)).toEqual(before);
    expect(() => queries.readSlot("reg-a", T + 9)).toThrow("clock reversal");
    expect(queries.readClaim(first.claimId, T + 10)?.version).toBe(1);
  });

  it("aborts the entire catalog read and its observations when the second expiry fails", () => {
    const { database, queries } = world();
    queries.acquire(acquisition(T));
    queries.acquire(acquisition(T, B, { registrationId: "reg-b" }));
    const ids = ["reg-a", "reg-b"];
    expect(queries.catalog(ids, T + 1).size).toBe(2);
    const before = snapshot(database);
    database.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON registration_claim_observations
      WHEN EXISTS(SELECT 1 FROM registration_claim_observations) BEGIN SELECT RAISE(ABORT,'clock failed'); END`);
    expect(() => queries.catalog(ids, T + TTL)).toThrow("clock failed");
    expect(snapshot(database)).toEqual(before);
    expect(() => queries.readSlot("reg-a", T)).toThrow("clock reversal");
    expect(() => database.exec("DELETE FROM projects WHERE id='reg-a'")).toThrow("registration claimed");
    database.exec("DROP TRIGGER fail_second");
    expect(queries.catalog(ids, T + TTL).size).toBe(0);
    expect(snapshot(database).clock).toHaveLength(2);
  });

  it("keeps the most recent claim events per registration without deleting unrelated audit", () => {
    const { database, queries } = world();
    const seed = database.prepare("INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES(?,?,'fixture','{}','then')");
    for (let i = 0; i < CLAIM_AUDIT_LIMIT; i++) seed.run("reg-a", "claim.expired");
    seed.run("reg-a", "other");
    seed.run("reg-b", "claim.expired");
    queries.acquire(acquisition(T));
    expect(audits(database)).toHaveLength(CLAIM_AUDIT_LIMIT);
    expect(audits(database).at(-1)?.event_type).toBe("claim.acquired");
    expect(audits(database, "reg-b")).toHaveLength(1);
    expect(database.prepare("SELECT 1 FROM audit_events WHERE event_type='other'").get()).toBeDefined();
  });

  it("goes with its registration, and a registration ID used again starts above every version the removed slot showed", () => {
    const { database, queries } = world();
    const onB = { registrationId: "reg-b", worktreePath: "/synthetic/reg-b-worktree" };
    queries.acquire(acquisition(T, A, onB));
    expect(() => database.prepare("DELETE FROM projects WHERE id='reg-b'").run()).toThrow("registration claimed");
    expect(queries.readSlot("reg-b", T + TTL)?.claim).toBeNull();
    database.prepare("DELETE FROM projects WHERE id='reg-b'").run();
    expect(snapshot(database).clock).toEqual([]);
    expect(queries.readSlot("reg-b", T + 1)).toBeNull();
    expect(slot(database, "reg-b")).toBeUndefined();
    expect(audits(database, "reg-b")).toEqual([]);
    sibling(database, "reg-b", 4101, "alpha");
    expect(queries.readSlot("reg-b", T + 1)).toEqual({ registrationId: "reg-b", version: 0, claim: null, legacyOccupied: false });
    // The removed slot was live at 1 and would have elapsed at 2: the new incarnation's first claim is 3.
    expect(queries.acquire(acquisition(T + 1, A, onB))).toMatchObject({ outcome: "acquired", claim: { version: 3 } });
    // The floor is global: a registration that never had a slot also starts above it.
    expect(queries.acquire(acquisition(T + 1))).toMatchObject({ outcome: "acquired", claim: { registrationId: "reg-a", version: 3 } });
  });

  it("is the store's claimSlots() port over its own connection", () => {
    const { database } = world();
    const host = Object.create(SqliteStateStore.prototype) as SqliteStateStore;
    (host as unknown as { database: Database.Database }).database = database;
    const port = host.claimSlots();
    expect(Object.keys(port).sort()).toEqual(["acquire", "forceRelease", "readClaim", "readSlot", "recheck", "release", "renew", "switchWorktree"]);
    const input = acquisition(T);
    expect(port.acquire(input)).toMatchObject({ outcome: "acquired", claim: { claimId: input.claimId, version: 1 } });
    expect(port.readSlot("reg-a", T)).toMatchObject({ version: 1, claim: { claimId: input.claimId } });
    expect(port.forceRelease({ registrationId: "reg-a", claimId: input.claimId, now: T + 1, by: "human:admin-1" })).toMatchObject({ outcome: "released", version: 2 });
  });
});

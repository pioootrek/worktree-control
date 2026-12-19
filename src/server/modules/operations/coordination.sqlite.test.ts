import { afterEach, describe, expect, it } from "vitest";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import type { CoordinationRow } from "@/server/infrastructure/sqlite/coordination-session-queries";
import { currentAuthority, mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import {
  cleanupCoordination, coordinationInstallation, delivered, FIRST_USE_MS, freshRow, IDLE_MS, instant, RECEIPT_MS, SECRET, sha256, T0, written,
  type Attempt, type CoordinationInstallation, type ReleaseExtra, type Served,
} from "./coordination.sqlite-fixture";
import { OperationError } from "./errors";
import { presented } from "./operations-fixture";
import { answer, deferred, heldAdmission } from "./runner-fixture";

/**
 * D1c-1 end to end: `coordination.open`, `renew` and `close` through the
 * listener boundary's coordination presentation and the runner's
 * `mutationRelease`, over one real installation (temporary SQLite store under
 * strict admission, its real idempotency retention and next-start repair,
 * startup activation) and one manual clock. No transport is mounted.
 *
 * The file proves what the unit tiers cannot see together: what a release
 * really delivered against what the effect really stored. Secret delivery
 * once and only from the initial execution (lost, partial and staged
 * deliveries consume it; keyed replays, also after a restart and after
 * expiry, give the ID alone; a fresh key opens an independent session that
 * adopts nothing); the stored row and the absence of plaintext anywhere;
 * idempotency conflicts across credential, generation and listener;
 * interleaved sessions of one credential; invalidation, revocation, listener
 * loss and a competing close between the effect and the final release;
 * repeat and concurrent close with one effect and one receipt; expiry at
 * equality; unix operator reconnect and restart without a credential, and
 * the anonymous open-mode identity of the real verifier.
 *
 * Store deadlines and counting, schema, activation, boundary minting and the
 * operations' own validation have their unit tests; here they are controls.
 */

afterEach(cleanupCoordination);

interface Opened { sessionId: string; secret: string; expiresAt: unknown }
type Credential = ReturnType<CoordinationInstallation["agent"]>[number];
const CONFLICT = answer("conflict", 409, "idempotency_conflict", "none", "not_started");

const open = (s: CoordinationInstallation, credentials: ReturnType<typeof presented>, extra: ReleaseExtra = {}, listener: Served = "mcp") =>
  s.attempt(s.ops().open, listener, credentials, { kind: "open" }, { idempotencyKey: "k-1", ...extra });
const renew = (s: CoordinationInstallation, credentials: ReturnType<typeof presented>, secret: string, extra: ReleaseExtra = {}, listener: Served = "mcp") =>
  s.attempt(s.ops().renew, listener, credentials, { kind: "active", secret }, extra);
const close = (s: CoordinationInstallation, credentials: ReturnType<typeof presented>, secret: string, extra: ReleaseExtra = {}, listener: Served = "mcp") =>
  s.attempt(s.ops().close, listener, credentials, { kind: "close", secret }, extra);

/** The only delivered value of an attempt that must have delivered exactly once. */
function only<T>(attempt: Attempt): T {
  expect(attempt.minted).toBeNull();
  expect(attempt.writes).toHaveLength(1);
  expect(attempt.writes[0]).toMatchObject({ kind: "commit", admitted: true });
  return attempt.writes[0]!.value as T;
}
/** An initial open: exactly `{ sessionId, secret, expiresAt }`, the secret in its grammar and carrying the ID. */
function opened(attempt: Attempt): Opened {
  const value = only<Opened>(attempt);
  expect(Object.keys(value).sort()).toEqual(["expiresAt", "secret", "sessionId"]);
  const match = SECRET.exec(value.secret);
  expect(match?.[1]).toBe(value.sessionId);
  return value;
}
const randomPart = (secret: string) => SECRET.exec(secret)![2]!;
/**
 * What refused an attempt that delivered nothing: the boundary at mint, a
 * written refusal or a returned one. `delivered` when something was
 * committed; the caller asserts the category it expects.
 */
function refusal(attempt: Attempt): Pick<PublicOperationError, "category"> & Partial<PublicOperationError> {
  if (attempt.minted !== null) {
    const [category, reason] = attempt.minted.split(":");
    return { category: category as PublicOperationError["category"], reason };
  }
  if (delivered(attempt).length > 0) return { category: "delivered" as PublicOperationError["category"] };
  const [first] = written(attempt);
  if (first) return first;
  if (attempt.result && attempt.result.status !== "committed") return attempt.result.error;
  throw new Error("Neither delivered nor refused.");
}
const failure = (call: () => unknown): string => {
  try { call(); return "succeeded"; } catch (error) { return error instanceof OperationError ? `${error.category}:${error.reason}` : "unexpected_error"; }
};
/** The live store's row count, readable only inside an admitted phase; `null` outside one. */
const sessionCount = (s: CoordinationInstallation): number | null => {
  try { return (s.current.database.prepare("SELECT count(*) AS n FROM coordination_sessions").get() as { n: number }).n; } catch { return null; }
};
async function betterAuth() {
  const s = await coordinationInstallation("better-auth");
  const [one, two] = s.agent("alice", 1, 2) as [Credential, Credential];
  const policy = await s.policy();
  const expectedRow = (value: Opened, credential: Credential, at: number, listener: Served = "mcp"): CoordinationRow => freshRow({
    id: value.sessionId, verifier: sha256(value.secret), installationId: policy.installationId, policyGeneration: policy.policyGeneration,
    mode: "better-auth", listener, actorKind: "agent", accountId: credential.accountId, path: "agent_token",
    credentialId: credential.credentialId, credentialGeneration: 1,
  }, at);
  return { s, one, two, policy, expectedRow };
}

describe("coordination.open over SQLite: the secret is delivered once, never retained", () => {
  it("delivers the secret on the initial execution, stores only its SHA-256, retains an ID-only receipt and replays it", async () => {
    const { s, one, expectedRow } = await betterAuth();
    const first = await open(s, one.presented);
    expect(first.result).toEqual({ status: "committed" });
    const value = opened(first);
    expect(instant(value.expiresAt)).toBe(T0 + FIRST_USE_MS);
    expect(await s.row(value.sessionId)).toEqual(expectedRow(value, one, T0));

    const records = await s.records();
    expect(records.map(record => record.state)).toEqual(["completed"]);
    const retained = JSON.stringify(records);
    expect(retained).toContain(value.sessionId);
    const random = randomPart(value.secret);
    for (const leak of [value.secret, random, sha256(value.secret)]) expect(retained).not.toContain(leak);
    // Nowhere in any table, in the database files or in the controller diagnostics.
    const stored = await s.everything();
    expect(stored).not.toContain(value.secret);
    expect(stored).not.toContain(random);
    expect(s.files().includes(Buffer.from(random, "utf8"))).toBe(false);
    expect(JSON.stringify(s.logs)).not.toContain(random);

    s.world.clock.now = T0 + 1_000;
    const replay = await open(s, one.presented);
    expect(only(replay)).toEqual({ sessionId: value.sessionId });
    expect(await s.rows()).toHaveLength(1);
    expect(await s.records()).toEqual(records);
  });

  it.each<[string, (s: CoordinationInstallation) => ReleaseExtra, (result: Attempt["result"]) => void]>([
    ["a partial write (the delivery callback received it, then threw)", () => ({ failing: "commit" }),
      result => expect(result).toMatchObject({ status: "commit_failed", error: { reason: "release_commit_failed", effect: "committed" } })],
    ["a caller gone after the effect", s => ({ connected: () => sessionCount(s) !== 1 }),
      result => expect(result).toMatchObject({ status: "refused", error: { effect: "committed" } })],
  ])("%s consumes the only delivery: keyed retries, also after a restart, get the ID alone; a fresh key opens an independent session", async (_name, policy, check) => {
    const { s, one, expectedRow } = await betterAuth();
    const first = await open(s, one.presented, policy(s));
    check(first.result);
    expect(delivered(first).length).toBeLessThanOrEqual(1);
    const [stored] = await s.rows();
    expect(stored).toBeDefined();
    const sessionId = String(stored!.id);
    const original = await s.row(sessionId);
    expect(original).toMatchObject({ createdAt: T0, expiresAt: T0 + FIRST_USE_MS, firstUsedAt: null, closedAt: null });
    expect((await s.records()).map(record => record.state)).toEqual(["completed"]);

    s.world.clock.now = T0 + 1_000;
    expect(only(await open(s, one.presented))).toEqual({ sessionId });
    await s.restart();
    expect(only(await open(s, one.presented))).toEqual({ sessionId });
    expect(await s.rows()).toHaveLength(1);

    // The repair: a fresh key, a new ID, a new secret; the first session is untouched and adopts nothing.
    const fresh = opened(await open(s, one.presented, { idempotencyKey: "k-2" }));
    expect(fresh.sessionId).not.toBe(sessionId);
    expect(await s.row(fresh.sessionId)).toEqual(expectedRow(fresh, one, T0 + 1_000));
    expect(await s.row(sessionId)).toEqual(original);
    expect(only(await open(s, one.presented))).toEqual({ sessionId });
    expect(only(await open(s, one.presented, { idempotencyKey: "k-2" }))).toEqual({ sessionId: fresh.sessionId });
    expect(await s.rows()).toHaveLength(2);

    // The orphan expires under its own first-use deadline; the new session outlives it.
    s.world.clock.now = T0 + FIRST_USE_MS;
    const partial = delivered(first)[0] as Opened | undefined;
    if (partial) expect(refusal(await renew(s, one.presented, partial.secret)).category).toBe("unauthenticated");
    expect(only(await renew(s, one.presented, fresh.secret))).toMatchObject({ sessionId: fresh.sessionId });
    expect(await s.row(sessionId)).toEqual(original);
    expect(JSON.stringify(await s.records())).not.toContain(randomPart(fresh.secret));
  });

  it("the same principal and key under another credential, credential generation or listener is idempotency_conflict, across a restart", async () => {
    const { s, one, two } = await betterAuth();
    const value = opened(await open(s, one.presented));
    const sessions = await s.rows(), records = await s.records();
    const conflicts = async () => {
      expect(written(await open(s, two.presented))).toEqual([CONFLICT]);
      expect(written(await open(s, one.presented, {}, "api"))).toEqual([CONFLICT]);
      s.world.verifier.update("agent_token", one.credentialId, current => ({ ...current, identity: { ...current.identity, generation: 2 } }));
      expect(written(await open(s, one.presented))).toEqual([CONFLICT]);
      s.world.verifier.update("agent_token", one.credentialId, current => ({ ...current, identity: { ...current.identity, generation: 1 } }));
      // Positive control: the original credential, generation and listener replay the receipt.
      expect(only(await open(s, one.presented))).toEqual({ sessionId: value.sessionId });
    };
    await conflicts();
    await s.restart();
    await conflicts();
    expect(await s.rows()).toEqual(sessions);
    expect(await s.records()).toEqual(records);
  });
});

describe("coordination sessions over SQLite: presentations are bound to their own row", () => {
  it("two sessions of one credential interleave: each presentation renews or closes only its own row", async () => {
    const { s, one, two } = await betterAuth();
    const first = opened(await open(s, one.presented));
    const second = opened(await open(s, one.presented, { idempotencyKey: "k-2" }));
    s.world.clock.now = T0 + 1_000;
    await s.use(first.sessionId);
    s.world.clock.now = T0 + 2_000;
    const before = await s.row(second.sessionId);
    const renewed = only<{ sessionId: string; expiresAt: unknown }>(await renew(s, one.presented, first.secret));
    expect(Object.keys(renewed).sort()).toEqual(["expiresAt", "sessionId"]);
    expect(renewed.sessionId).toBe(first.sessionId);
    expect(instant(renewed.expiresAt)).toBe(T0 + 2_000 + IDLE_MS);
    expect(await s.row(first.sessionId)).toMatchObject({ expiresAt: T0 + 2_000 + IDLE_MS, firstUsedAt: T0 + 1_000 });
    expect(await s.row(second.sessionId)).toEqual(before);

    s.world.clock.now = T0 + 3_000;
    const afterRenew = await s.row(first.sessionId);
    const closed = only<{ sessionId: string; closedAt: unknown }>(await close(s, one.presented, second.secret));
    expect(Object.keys(closed).sort()).toEqual(["closedAt", "sessionId"]);
    expect(closed.sessionId).toBe(second.sessionId);
    expect(instant(closed.closedAt)).toBe(T0 + 3_000);
    expect(await s.row(first.sessionId)).toEqual(afterRenew);

    // A spliced secret, another credential of the same account and another listener present nothing.
    const snapshot = await s.rows();
    for (const attempt of [
      await renew(s, one.presented, `wcs_${second.sessionId}_${randomPart(first.secret)}`),
      await close(s, one.presented, `wcs_${first.sessionId}_${randomPart(second.secret)}`),
      await renew(s, two.presented, first.secret),
      await close(s, two.presented, first.secret),
      await renew(s, one.presented, first.secret, {}, "api"),
      await close(s, one.presented, first.secret, {}, "api"),
    ]) expect(refusal(attempt).category).toBe("unauthenticated");
    expect(await s.rows()).toEqual(snapshot);
    expect(only(await renew(s, one.presented, first.secret))).toMatchObject({ sessionId: first.sessionId });
  });

  it("expiry at equality: one millisecond before, renewal answers without moving the first-use deadline; at it nothing presents, yet the open receipt replays", async () => {
    const { s, one } = await betterAuth();
    const value = opened(await open(s, one.presented));
    const created = await s.row(value.sessionId);
    s.world.clock.now = T0 + FIRST_USE_MS - 1;
    const renewed = only<{ sessionId: string; expiresAt: unknown }>(await renew(s, one.presented, value.secret));
    expect({ ...renewed, expiresAt: instant(renewed.expiresAt) }).toEqual({ sessionId: value.sessionId, expiresAt: T0 + FIRST_USE_MS });
    expect(await s.row(value.sessionId)).toEqual(created);

    s.world.clock.now = T0 + FIRST_USE_MS;
    expect(refusal(await renew(s, one.presented, value.secret)).category).toBe("unauthenticated");
    expect(refusal(await close(s, one.presented, value.secret)).category).not.toBe("delivered");
    expect(await s.row(value.sessionId)).toEqual(created);
    expect(only(await open(s, one.presented))).toEqual({ sessionId: value.sessionId });
    s.world.clock.now = T0 + FIRST_USE_MS + 60_000;
    expect(only(await open(s, one.presented))).toEqual({ sessionId: value.sessionId });
    expect(refusal(await renew(s, one.presented, value.secret)).category).toBe("unauthenticated");
    // A fresh key is a new session, never the expired one revived.
    const fresh = opened(await open(s, one.presented, { idempotencyKey: "k-2" }));
    expect(fresh.sessionId).not.toBe(value.sessionId);
    // The expired row is either swept by that open or left exactly as it was.
    const expired = await s.row(value.sessionId);
    expect(expired === null || JSON.stringify(expired) === JSON.stringify(created)).toBe(true);
  });
});

describe("coordination sessions over SQLite: a change between the effect and the final release", () => {
  it("an open whose new row is invalidated while staged delivers no secret; the keyed retry gets the ID alone", async () => {
    const { s, one } = await betterAuth();
    const first = await open(s, one.presented, { stage: async () => { await activateCoordinationSessions(s.current.store, "token"); } });
    expect(delivered(first)).toEqual([]);
    expect(first.staged).toHaveLength(1);
    const staged = first.staged[0] as Opened;
    expect(written(first).length).toBeLessThanOrEqual(1);
    expect(refusal(first)).toMatchObject({ effect: "committed" });
    expect(JSON.stringify(first.writes)).not.toContain(randomPart(staged.secret));
    expect(await s.rows()).toEqual([]);
    expect((await s.records()).map(record => record.state)).toEqual(["completed"]);
    expect(only(await open(s, one.presented))).toEqual({ sessionId: staged.sessionId });
    expect(await s.rows()).toEqual([]);
    expect(refusal(await renew(s, one.presented, staged.secret)).category).toBe("unauthenticated");
  });

  it("an open whose listener closes after the effect delivers no secret; the session and its receipt stay", async () => {
    const { s, one } = await betterAuth();
    s.listeners.mcp = () => sessionCount(s) !== 1;
    const first = await open(s, one.presented);
    expect(delivered(first)).toEqual([]);
    expect(refusal(first)).toMatchObject({ category: "unauthenticated", reason: "listener_closed", effect: "committed" });
    const [stored] = await s.rows();
    expect(stored).toMatchObject({ created_at: T0, closed_at: null });
    s.listeners.mcp = () => true;
    expect(only(await open(s, one.presented))).toEqual({ sessionId: stored!.id });
  });

  it("a close whose credential is revoked while staged is a committed refusal; after reinstatement the repeat close returns the original receipt and writes nothing", async () => {
    const { s, one } = await betterAuth();
    const value = opened(await open(s, one.presented));
    s.world.clock.now = T0 + 1_000;
    const first = await close(s, one.presented, value.secret, { stage: () => { s.world.verifier.revoke("agent_token", one.credentialId); } });
    expect(delivered(first)).toEqual([]);
    expect(written(first).length).toBeLessThanOrEqual(1);
    expect(refusal(first)).toMatchObject({ category: "unauthenticated", reason: "credential_no_longer_valid", effect: "committed" });
    const closedRow = await s.row(value.sessionId);
    expect(closedRow).toMatchObject({ closedAt: T0 + 1_000, retainUntil: T0 + 1_000 + RECEIPT_MS });
    expect(refusal(await close(s, one.presented, value.secret)).category).toBe("unauthenticated");

    s.world.verifier.register(one.secret, "agent_token", one.credentialId, { kind: "agent", accountId: one.accountId });
    s.world.clock.now = T0 + 5_000;
    const repeat = only<{ sessionId: string; closedAt: unknown }>(await close(s, one.presented, value.secret));
    expect({ ...repeat, closedAt: instant(repeat.closedAt) }).toEqual({ sessionId: value.sessionId, closedAt: T0 + 1_000 });
    expect(await s.row(value.sessionId)).toEqual(closedRow);
    // The terminal proof confers no active session.
    expect(refusal(await renew(s, one.presented, value.secret)).category).not.toBe("delivered");
  });

  it("a renewal that loses to a close while staged is refused; the close keeps its receipt and nothing revives the session", async () => {
    const { s, one } = await betterAuth();
    const value = opened(await open(s, one.presented));
    s.world.clock.now = T0 + 1_000;
    await s.use(value.sessionId);
    s.world.clock.now = T0 + 2_000;
    const competing: { close?: Attempt } = {};
    const renewal = await renew(s, one.presented, value.secret, { stage: async () => { competing.close = await close(s, one.presented, value.secret); } });
    expect(delivered(renewal)).toEqual([]);
    expect(refusal(renewal)).toMatchObject({ effect: "committed" });
    expect(competing.close).toBeDefined();
    const receipt = only<{ sessionId: string; closedAt: unknown }>(competing.close!);
    expect({ ...receipt, closedAt: instant(receipt.closedAt) }).toEqual({ sessionId: value.sessionId, closedAt: T0 + 2_000 });
    const closedRow = await s.row(value.sessionId);
    expect(closedRow).toMatchObject({ closedAt: T0 + 2_000, expiresAt: T0 + 2_000 + IDLE_MS });
    s.world.clock.now = T0 + 3_000;
    expect(refusal(await renew(s, one.presented, value.secret)).category).toBe("unauthenticated");
    expect(await s.row(value.sessionId)).toEqual(closedRow);
  });
});

describe("coordination.close over SQLite: one effect, one receipt", () => {
  it("two concurrent closes of one session and a later repeat return the identical receipt; after its retention nothing is replaced", async () => {
    const { s, one } = await betterAuth();
    const value = opened(await open(s, one.presented));
    s.world.clock.now = T0 + 1_000;
    const contexts: AuthenticationContext[] = [];
    for (let n = 0; n < 2; n++) {
      const minted = await s.mint("mcp", one.presented, { kind: "close", secret: value.secret });
      if (!minted.ok) throw new Error(minted.error);
      contexts.push(minted.context);
    }
    // The second close is admitted while the first is between its phases, or right after it.
    const a = new AbortController(), b = new AbortController();
    const between = deferred(), bDone = deferred();
    const counts = { a: 0, b: 0 };
    const runner = s.current.runnerOn(heldAdmission(s.current.store.admission, options => {
      if (options?.signal === a.signal && ++counts.a === 2) { between.resolve(); return bDone.promise; }
      if (options?.signal === b.signal && ++counts.b === 1) return between.promise;
      return undefined;
    }));
    const first = s.release(s.ops().close, contexts[0]!, { signal: a.signal }, runner);
    void first.finally(() => between.resolve());
    const second = s.release(s.ops().close, contexts[1]!, { signal: b.signal }, runner);
    void second.finally(() => bDone.resolve());
    const [left, right] = await Promise.all([first, second]);
    const receipt = only<{ sessionId: string; closedAt: unknown }>({ minted: null, ...left });
    expect({ ...receipt, closedAt: instant(receipt.closedAt) }).toEqual({ sessionId: value.sessionId, closedAt: T0 + 1_000 });
    expect(only({ minted: null, ...right })).toEqual(receipt);
    const closedRow = await s.row(value.sessionId);
    expect(closedRow).toMatchObject({ closedAt: T0 + 1_000, retainUntil: T0 + 1_000 + RECEIPT_MS });

    s.world.clock.now = T0 + 1_000 + RECEIPT_MS - 1;
    expect(only(await close(s, one.presented, value.secret))).toEqual(receipt);
    expect(await s.row(value.sessionId)).toEqual(closedRow);
    expect(await s.records()).toEqual([expect.objectContaining({ operation_id: "coordination.open" })]);

    s.world.clock.now = T0 + 1_000 + RECEIPT_MS;
    expect(refusal(await close(s, one.presented, value.secret)).category).not.toBe("delivered");
    expect(refusal(await renew(s, one.presented, value.secret)).category).not.toBe("delivered");
    const remaining = await s.rows();
    expect(remaining.every(row => row.id === value.sessionId)).toBe(true);
  });
});

describe("coordination sessions over SQLite: the unix operator and the anonymous installation", () => {
  it("a unix operator session resumes after a reconnect and a restart without a credential, and ends with the policy generation", async () => {
    const s = await coordinationInstallation("token");
    const policy = await s.policy();
    const value = opened(await open(s, presented(), {}, "unix"));
    expect(await s.row(value.sessionId)).toEqual(freshRow({
      id: value.sessionId, verifier: sha256(value.secret), installationId: policy.installationId, policyGeneration: policy.policyGeneration,
      mode: "token", listener: "unix", actorKind: "operator", accountId: null, path: "operator_unix", credentialId: null, credentialGeneration: null,
    }, T0));
    const binding = { kind: "local_operator", installationId: policy.installationId, actor: "operator", via: "unix", mode: "token", policyGeneration: policy.policyGeneration };
    const active = await s.mint("unix", presented(), { kind: "active", secret: value.secret });
    if (!active.ok) throw new Error(active.error);
    expect(await s.admitted(() => currentAuthority(active.context).coordinationSession)).toEqual({ id: value.sessionId, generation: 1, binding });

    // Listener loss, then a new connection on the reopened listener: the same session, no old socket as authority.
    s.listeners.unix = () => false;
    expect(await s.admitted(() => failure(() => currentAuthority(active.context)))).toBe("unauthenticated:listener_closed");
    expect(refusal(await renew(s, presented(), value.secret, {}, "unix")).category).toBe("unauthenticated");
    s.listeners.unix = () => true;
    s.world.clock.now = T0 + 1_000;
    expect(only(await renew(s, presented(), value.secret, {}, "unix"))).toMatchObject({ sessionId: value.sessionId });

    await s.restart();
    s.world.clock.now = T0 + 2_000;
    expect(only(await renew(s, presented(), value.secret, {}, "unix"))).toMatchObject({ sessionId: value.sessionId });
    expect(only(await open(s, presented(), {}, "unix"))).toEqual({ sessionId: value.sessionId });
    const resumed = await s.mint("unix", presented(), { kind: "active", secret: value.secret });
    if (!resumed.ok) throw new Error(resumed.error);
    expect(await s.admitted(() => currentAuthority(resumed.context).coordinationSession)).toEqual({ id: value.sessionId, generation: 1, binding });

    // Another listener, even with the installation's full authority, and an offline context present nothing.
    const snapshot = await s.rows();
    for (const listener of ["api", "mcp"] as const) {
      expect(refusal(await renew(s, s.installationBearer(), value.secret, {}, listener)).category).toBe("unauthenticated");
      expect(refusal(await close(s, s.installationBearer(), value.secret, {}, listener)).category).toBe("unauthenticated");
    }
    const offline = await s.release(s.ops().open, mintOfflineContext({ mode: "token", lockHeld: () => true }), { idempotencyKey: "k-offline" });
    expect(delivered({ writes: offline.writes })).toEqual([]);
    expect(await s.rows()).toEqual(snapshot);

    // A policy-generation change ends the binding for good; a new open binds the new generation.
    await s.rotate();
    const rotated = await s.policy();
    expect(rotated.policyGeneration).not.toBe(policy.policyGeneration);
    expect(refusal(await renew(s, presented(), value.secret, {}, "unix")).category).toBe("unauthenticated");
    expect(await s.row(value.sessionId)).toBeNull();
    const next = opened(await open(s, presented(), { idempotencyKey: "k-2" }, "unix"));
    expect(await s.row(next.sessionId)).toMatchObject({ policyGeneration: rotated.policyGeneration, listener: "unix", credentialId: null });
  });

  it("an anonymous open-mode session binds the real verifier's identity; only an active presentation is ordinary authority", async () => {
    const s = await coordinationInstallation("open");
    const policy = await s.policy();
    const value = opened(await open(s, presented(), {}, "api"));
    const stored = await s.row(value.sessionId);
    expect(stored).toMatchObject({ mode: "open", listener: "api", actorKind: "installation", accountId: null,
      path: "anonymous_installation", credentialId: "anonymous-installation", installationId: policy.installationId, policyGeneration: policy.policyGeneration });
    expect(Number.isSafeInteger(stored!.credentialGeneration)).toBe(true);
    // The same principal on another listener with the same key.
    expect(written(await open(s, presented(), {}, "mcp"))).toEqual([CONFLICT]);

    const mint = async (kind: "open" | "active" | "close") => {
      const minted = await s.mint("api", presented(), kind === "open" ? { kind } : { kind, secret: value.secret });
      if (!minted.ok) throw new Error(minted.error);
      return minted.context;
    };
    const [opening, active, closing] = [await mint("open"), await mint("active"), await mint("close")];
    expect(await s.admitted(() => currentAuthority(active).coordinationSession)).toEqual({ id: value.sessionId, generation: 1,
      binding: { kind: "credential", path: "anonymous_installation", credentialId: "anonymous-installation", generation: stored!.credentialGeneration } });
    expect(await s.admitted(() => active.revalidate().actor)).toEqual({ kind: "installation" });
    for (const dedicated of [opening, closing]) {
      expect(await s.admitted(() => failure(() => currentAuthority(dedicated)))).toMatch(/^unauthenticated:/);
      expect(await s.admitted(() => failure(() => dedicated.revalidate()))).toMatch(/^unauthenticated:/);
    }
    // Each operation takes only its own presentation.
    s.world.clock.now = T0 + 1_000;
    const snapshot = await s.rows();
    const wrong = [await s.release(s.ops().renew, closing), await s.release(s.ops().close, active)];
    for (const attempt of wrong) expect(delivered(attempt)).toEqual([]);
    expect(await s.rows()).toEqual(snapshot);
    expect(only(await renew(s, presented(), value.secret, {}, "api"))).toMatchObject({ sessionId: value.sessionId });
    const receipt = only<{ sessionId: string; closedAt: unknown }>({ minted: null, ...await s.release(s.ops().close, closing) });
    expect({ ...receipt, closedAt: instant(receipt.closedAt) }).toEqual({ sessionId: value.sessionId, closedAt: T0 + 1_000 });
    // The binding closed under a context minted while it was active: that context is no longer authority.
    expect(await s.admitted(() => failure(() => currentAuthority(active)))).toMatch(/^unauthenticated:/);
    expect(delivered(await s.release(s.ops().renew, active))).toEqual([]);

    await s.restart();
    expect(only(await open(s, presented(), {}, "api"))).toEqual({ sessionId: value.sessionId });
    expect(JSON.stringify(await s.records())).not.toContain(randomPart(value.secret));
  });
});

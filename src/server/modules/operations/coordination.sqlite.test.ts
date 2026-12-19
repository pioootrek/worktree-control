import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AuthenticationMode, CoordinationCloseResult, CoordinationRenewResult, ListenerKind, PublicOperationError,
} from "@/shared/contracts/operations";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import type { DatabaseAdmission } from "@/server/database-admission";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { AuthenticationService } from "@/server/modules/authentication";
import { resolveAppPaths, type AppPaths } from "@/server/paths";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { AcceptedPath, PresentedCredentials } from "./acceptance";
import { InstallationVerifier } from "./adapters/installation-verifier";
import {
  createListenerBoundary, currentAuthority, mintOfflineContext, type AuthenticationContext, type CredentialVerifier,
} from "./authentication-context";
import { createCoordinationOperations, type CoordinationOperations } from "./coordination";
import type { CoordinationRow } from "./coordination-authority";
import { OperationError } from "./errors";
import { OperationRegistry, type AnyOperation } from "./operation";
import { A, createWorld, presented } from "./operations-fixture";
import { OperationRunner, type MutationReleaseOptions, type MutationReleaseResult } from "./runner";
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
 * equality, at the first-use, idle and absolute deadlines, across restarts
 * and a clock set back by one, where a verified expired presentation deletes
 * exactly its own row; unix operator reconnect and restart without a
 * credential, and the anonymous open-mode identity of the real verifier.
 * Every released time is the exact canonical UTC instant, never a number.
 *
 * Store deadlines and counting, schema, activation, boundary minting and the
 * operations' own validation have their unit tests; here they are controls.
 *
 * The installation fixture lives in this file on purpose: the schema guards
 * scan every non-test file under `src/` and confine the session table's text,
 * the session port and every store opening to their listed owners.
 */

// ---------------------------------------------------------------------------
// One real installation on one manual clock.

const T0 = Date.parse("2026-12-19T12:00:00.000Z");
const FIRST_USE_MS = 120_000;
const IDLE_MS = 3_600_000;
const LIFETIME_MS = 28_800_000;
const RECEIPT_MS = 120_000;
/** `wcs_<lowercase UUID v4>_<64 lowercase hex>`; the UUID is the session ID. */
const SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_([0-9a-f]{64})$/;
const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
/** A stored time as the one canonical instant a release carries (`YYYY-MM-DDTHH:mm:ss.sssZ`); compared with `toBe`/`toEqual`, a number never matches. */
const iso = (time: number): string => new Date(time).toISOString();
/** An agent token verifier's credential ID (36 characters of lowercase hex and '-'). */
const agentCredential = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
/** The coordination presentation a listener supplies beside the request's credentials. */
type Presentation = { kind: "open" } | { kind: "active" | "close"; secret: string };
/** The listeners that may carry a coordination presentation; worker and offline never do. */
type Served = Extract<ListenerKind, "api" | "mcp" | "unix">;

const INSTALLATION_PATHS: ReadonlySet<AcceptedPath> = new Set<AcceptedPath>(["anonymous_installation", "installation_token"]);
const ACTOR = "local-cli";

/** One delivery callback call: what it received and whether it ran inside an admitted phase of the real gate. */
interface Written { kind: "commit" | "refuse"; value: unknown; admitted: boolean }
interface Attempt {
  /** The boundary's refusal at mint (`category:reason`), or null when a context was minted. */
  minted: string | null;
  result: MutationReleaseResult | null;
  writes: Written[];
  /** Every value `stage` received, in order. */
  staged: unknown[];
}
interface ReleaseExtra extends Partial<Omit<MutationReleaseOptions<object>, "commit" | "refuse" | "stage">> {
  /** Runs outside admission, between the effect and the final release, as a buffering transport does. */
  stage?: (value: unknown) => Promise<void> | void;
  /** Make that callback record its call and then throw (a partial or lost write). */
  failing?: "commit" | "refuse";
}

const roots: string[] = [];
const closers: Array<() => void> = [];
function cleanupCoordination(): void {
  for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

function paths(): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "coordination-sqlite-"));
  roots.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}

/**
 * A synthetic installation whose controller runs in the active `mode`. In
 * token mode its installation token is issued at the first start, before
 * strict admission, as a first start does.
 *
 * Credentials: the anonymous and installation-token paths use the real
 * `InstallationVerifier` on the store's policy; agent and human credentials
 * come from the fixture verifier, registered without a coordination session
 * (the boundary, not a credential verifier, resolves a session). Credential
 * IDs follow the grammars step 59 stores.
 */
async function coordinationInstallation(mode: AuthenticationMode) {
  const location = paths();
  const world = createWorld({ now: T0 });
  const logs: unknown[] = [];
  const listeners: Record<Served, () => boolean> = { api: () => true, mcp: () => true, unix: () => true };
  const clock = () => world.clock.now;
  let installationToken: string | null = null;

  async function owner() {
    const store = new SqliteStateStore(location.databasePath);
    closers.push(() => store.close());
    if (mode === "token" && installationToken === null) installationToken = new AuthenticationService(store).generateToken(ACTOR).token;
    const retention = await initializeOperationRetention({ store, now: clock,
      logs: { controller: (event: string, details?: Record<string, unknown>) => { logs.push({ event, details }); } } });
    if (!retention) throw new Error("retention unavailable");
    // Startup order of the controller: invalidation and the sweep for the activated mode, on the manual clock, before any normal admission.
    await activateCoordinationSessions(store, mode, clock);
    store.requireAdmission();
    const database = ownedFixtureDatabase(store);
    const installation = new InstallationVerifier({ mode, reader: store });
    const verifier: CredentialVerifier = {
      verify: (path, secret) => INSTALLATION_PATHS.has(path) ? installation.verify(path, secret) : world.verifier.verify(path, secret),
      current: identity => INSTALLATION_PATHS.has(identity.path) ? installation.current(identity) : world.verifier.current(identity),
    };
    const sessions = store.coordinationSessions();
    const boundary = (listener: Served) => createListenerBoundary({
      mode, listener, verifier, open: () => listeners[listener](),
      coordination: { store: sessions, now: clock },
    });
    const boundaries = { api: boundary("api"), mcp: boundary("mcp"), unix: boundary("unix") };
    const registry = new OperationRegistry();
    // The trusted definitions; the registry's sealed copies keep their trust.
    const created = createCoordinationOperations();
    const operations = { open: registry.register(created.open), renew: registry.register(created.renew), close: registry.register(created.close) } as CoordinationOperations;
    const runtime = { ...world.runtime({ idempotency: retention.idempotency, fingerprintKey: retention.fingerprintKey }), admission: store.admission };
    const runner = new OperationRunner(runtime);
    /** A runner of this owner on another admission (an interleaving of the real gate). */
    const runnerOn = (admission: DatabaseAdmission) => new OperationRunner({ ...runtime, admission });
    return { store, database, sessions, boundaries, operations, runner, runnerOn };
  }

  const state = { current: await owner() };
  const admitted = <T>(read: () => T) => state.current.store.admission.run(read);

  /** Every value a boundary threw, kept for the diagnostics scan. */
  const refusals: unknown[] = [];
  /** Mints inside one admitted phase of the real gate; a boundary refusal is returned as `category:reason`. */
  const mint = (listener: Served, credentials: PresentedCredentials, presentation: Presentation) => admitted(() => {
    try {
      return { ok: true as const, context: state.current.boundaries[listener].mint(credentials, presentation) };
    } catch (error) {
      refusals.push(error);
      return { ok: false as const, error: error instanceof OperationError ? `${error.category}:${error.reason}` : "unexpected_error" };
    }
  });

  /** One `mutationRelease` of `operation` with input `{}`. */
  async function release(operation: AnyOperation, context: AuthenticationContext, extra: ReleaseExtra = {}, runner = state.current.runner) {
    const target = state.current;
    const writes: Written[] = [];
    const staged: unknown[] = [];
    const { failing, stage, ...policy } = extra;
    const record = (kind: Written["kind"], value: unknown) => {
      writes.push({ kind, value: structuredClone(value), admitted: target.store.admissionSnapshot().coreActive > 0 });
      if (failing === kind) throw new Error("socket gone");
    };
    const options: MutationReleaseOptions<object> = {
      eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER,
      commit(value) { record("commit", value); }, refuse(error) { record("refuse", error); },
      ...(stage ? { stage: async (value: object) => { staged.push(structuredClone(value)); await stage(value); } } : {}),
      ...policy,
    };
    const result = await runner.mutationRelease(operation, context, {}, options);
    return { result, writes, staged };
  }

  /** Mint with `presentation`, then release `operation` on that context. */
  async function attempt(operation: AnyOperation, listener: Served, credentials: PresentedCredentials, presentation: Presentation,
    extra: ReleaseExtra = {}): Promise<Attempt> {
    const minted = await mint(listener, credentials, presentation);
    if (!minted.ok) return { minted: minted.error, result: null, writes: [], staged: [] };
    return { minted: null, ...await release(operation, minted.context, extra) };
  }

  /** The stored row through the store's own reader, in a fresh admission. */
  const row = (id: string) => admitted(() => state.current.sessions.read(id));
  /** Every coordination row, every column, ordered by creation. */
  const rows = () => admitted(() => state.current.database.prepare("SELECT * FROM coordination_sessions ORDER BY created_at, id").all() as Record<string, unknown>[]);
  /** Every idempotency record, every column. */
  const records = () => admitted(() => state.current.database.prepare("SELECT * FROM operation_idempotency ORDER BY operation_id, principal, idempotency_key").all() as Record<string, unknown>[]);
  /** Every row of every table, as JSON text (blobs as hex). */
  const everything = () => admitted(() => {
    const database = state.current.database;
    const tables = (database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as { name: string }[]).map(table => table.name);
    return JSON.stringify(tables.map(name => [name, database.prepare(`SELECT * FROM "${name.replaceAll("\"", "\"\"")}"`).all()]),
      (_key, value: unknown) => Buffer.isBuffer(value) ? value.toString("hex")
        : typeof value === "object" && value !== null && (value as { type?: unknown }).type === "Buffer" ? Buffer.from((value as { data: number[] }).data).toString("hex") : value);
  });
  /** The database file and its WAL and shared-memory companions, as stored. */
  const files = () => Buffer.concat(["", "-wal", "-shm"].map(suffix => location.databasePath + suffix).filter(existsSync).map(file => readFileSync(file)));
  /** A qualifying use, as a mounted consumer records it at `now` (no D1c-1 operation does); answers the stored row. */
  const use = (id: string) => admitted(() => state.current.sessions.use(state.current.sessions.read(id)!, world.clock.now));
  /** A close of the store and a new owner of the same database at the current clock: a controller restart. */
  const restart = async () => { state.current.store.close(); state.current = await owner(); };
  /** Rotation of the installation token in token mode: a new token and a new policy generation. */
  const rotate = () => admitted(() => { installationToken = new AuthenticationService(state.current.store).rotateToken(ACTOR).token; });

  /** An agent account in better-auth mode with fixture agent tokens, all of generation 1. */
  const agent = (name: string, ...credentials: number[]) => {
    const accountId = A(name);
    world.grants.account(accountId, "agent");
    return credentials.map(n => {
      const credentialId = agentCredential(n), secret = `token-${name}-${n}`;
      world.verifier.register(secret, "agent_token", credentialId, { kind: "agent", accountId });
      return { accountId, credentialId, secret, presented: presented({ bearers: [{ class: "agent_token", secret }] }) };
    });
  };
  /** The installation token of token mode, as the API or MCP listener presents it. */
  const installationBearer = () => {
    if (installationToken === null) throw new Error("not a token-mode installation");
    return presented({ bearers: [{ class: "installation_token", secret: installationToken }] });
  };

  return Object.assign(state, {
    mode, world, logs, listeners, refusals, mint, release, attempt, row, rows, records, everything, files, use, restart, rotate,
    agent, installationBearer, admitted, policy: () => admitted(() => state.current.sessions.policy()),
    ops: () => state.current.operations,
  });
}
type CoordinationInstallation = Awaited<ReturnType<typeof coordinationInstallation>>;

/** The values delivered by `commit`, in order. */
const delivered = (attempt: Pick<Attempt, "writes">) => attempt.writes.filter(write => write.kind === "commit").map(write => write.value);
/** The refusals written by `refuse`, in order. */
const written = (attempt: Pick<Attempt, "writes">) => attempt.writes.filter(write => write.kind === "refuse").map(write => write.value as PublicOperationError);

/** The row `coordination.open` must have stored for a fresh session at `at`. */
function freshRow(base: Pick<CoordinationRow, "id" | "verifier" | "installationId" | "policyGeneration" | "mode" | "listener" | "actorKind"
  | "accountId" | "path" | "credentialId" | "credentialGeneration">, at: number): CoordinationRow {
  return { ...base, generation: 1, createdAt: at, firstUsedAt: null, lastActivityAt: null, expiresAt: at + FIRST_USE_MS, closedAt: null, retainUntil: null };
}

// ---------------------------------------------------------------------------
// Assertions.

afterEach(cleanupCoordination);

interface Opened { sessionId: string; secret: string; expiresAt: string }
type Credential = ReturnType<CoordinationInstallation["agent"]>[number];
const CONFLICT = answer("conflict", 409, "idempotency_conflict", "none", "not_started");
/** The boundary's refusal of a verified presentation whose row is not usable at the phase clock. */
const NOT_LIVE = { category: "unauthenticated", reason: "coordination_session_not_live" };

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
  /** The session reference an active presentation of `credential` carries. */
  const sessionRef = (sessionId: string, credential: Credential) => ({ id: sessionId, generation: 1,
    binding: { kind: "credential", path: "agent_token", credentialId: credential.credentialId, generation: 1 } });
  return { s, one, two, policy, expectedRow, sessionRef };
}

describe("coordination.open over SQLite: the secret is delivered once, never retained", () => {
  it("delivers the secret on the initial execution, stores only its SHA-256, retains an ID-only receipt and replays it", async () => {
    const { s, one, expectedRow } = await betterAuth();
    const first = await open(s, one.presented);
    expect(first.result).toEqual({ status: "committed" });
    const value = opened(first);
    expect(value.expiresAt).toBe(iso(T0 + FIRST_USE_MS));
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
    // A verified presentation of the expired orphan deletes exactly that row; never presented, it stays as it was.
    expect(await s.row(sessionId)).toEqual(partial ? null : original);
    expect(await s.row(fresh.sessionId)).toEqual(expectedRow(fresh, one, T0 + 1_000));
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
    const renewed = only<CoordinationRenewResult>(await renew(s, one.presented, first.secret));
    expect(Object.keys(renewed).sort()).toEqual(["expiresAt", "sessionId"]);
    expect(renewed).toEqual({ sessionId: first.sessionId, expiresAt: iso(T0 + 2_000 + IDLE_MS) });
    expect(await s.row(first.sessionId)).toMatchObject({ expiresAt: T0 + 2_000 + IDLE_MS, firstUsedAt: T0 + 1_000 });
    expect(await s.row(second.sessionId)).toEqual(before);

    s.world.clock.now = T0 + 3_000;
    const afterRenew = await s.row(first.sessionId);
    const closed = only<CoordinationCloseResult>(await close(s, one.presented, second.secret));
    expect(Object.keys(closed).sort()).toEqual(["closedAt", "sessionId"]);
    expect(closed).toEqual({ sessionId: second.sessionId, closedAt: iso(T0 + 3_000) });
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
    const renewed = only<CoordinationRenewResult>(await renew(s, one.presented, value.secret));
    expect(renewed).toEqual({ sessionId: value.sessionId, expiresAt: iso(T0 + FIRST_USE_MS) });
    expect(await s.row(value.sessionId)).toEqual(created);

    s.world.clock.now = T0 + FIRST_USE_MS;
    expect(refusal(await renew(s, one.presented, value.secret))).toEqual(NOT_LIVE);
    // The verified expired presentation deleted exactly that row, durably.
    expect(await s.row(value.sessionId)).toBeNull();
    expect(refusal(await close(s, one.presented, value.secret)).category).toBe("unauthenticated");
    expect(await s.row(value.sessionId)).toBeNull();
    expect(only(await open(s, one.presented))).toEqual({ sessionId: value.sessionId });
    s.world.clock.now = T0 + FIRST_USE_MS + 60_000;
    expect(only(await open(s, one.presented))).toEqual({ sessionId: value.sessionId });
    expect(refusal(await renew(s, one.presented, value.secret)).category).toBe("unauthenticated");
    // A fresh key is a new session, never the expired one revived.
    const fresh = opened(await open(s, one.presented, { idempotencyKey: "k-2" }));
    expect(fresh.sessionId).not.toBe(value.sessionId);
    expect(await s.row(value.sessionId)).toBeNull();
  });
});

describe("coordination sessions over SQLite: idle expiry and the absolute limit across restarts", () => {
  it("a used session expires exactly at its idle deadline across a restart: ordinary authority one millisecond before, deleted at it, and a clock set back by a restart revives nothing", async () => {
    const { s, one, two, sessionRef } = await betterAuth();
    const target = opened(await open(s, one.presented));
    const unused = opened(await open(s, one.presented, { idempotencyKey: "k-2" }));
    const other = opened(await open(s, two.presented, { idempotencyKey: "k-3" }));
    const used = T0 + 1_000, idle = used + IDLE_MS;
    s.world.clock.now = used;
    expect(await s.use(target.sessionId)).toMatchObject({ firstUsedAt: used, lastActivityAt: used, expiresAt: idle, closedAt: null });
    expect(await s.use(other.sessionId)).toMatchObject({ firstUsedAt: used, lastActivityAt: used, expiresAt: idle, closedAt: null });
    await s.restart();

    // Prior success, one millisecond before: the active presentation is ordinary authority and writes nothing.
    s.world.clock.now = idle - 1;
    const before = await s.row(target.sessionId);
    expect(before).toMatchObject({ lastActivityAt: used, expiresAt: idle });
    const active = await s.mint("mcp", one.presented, { kind: "active", secret: target.secret });
    if (!active.ok) throw new Error(active.error);
    expect(await s.admitted(() => currentAuthority(active.context).coordinationSession)).toEqual(sessionRef(target.sessionId, one));
    expect(await s.row(target.sessionId)).toEqual(before);
    // The unrelated used session is renewed at that instant: its deadline moves, renewal records no activity.
    expect(only<CoordinationRenewResult>(await renew(s, two.presented, other.secret))).toEqual({ sessionId: other.sessionId, expiresAt: iso(idle - 1 + IDLE_MS) });
    const otherRow = await s.row(other.sessionId), unusedRow = await s.row(unused.sessionId);
    expect(otherRow).toMatchObject({ lastActivityAt: used, expiresAt: idle - 1 + IDLE_MS, closedAt: null });
    expect(unusedRow).toMatchObject({ firstUsedAt: null, expiresAt: T0 + FIRST_USE_MS, closedAt: null });

    // At equality: refused, and the verified expired presentation deletes exactly its own row.
    s.world.clock.now = idle;
    expect(refusal(await renew(s, one.presented, target.secret))).toEqual(NOT_LIVE);
    expect(await s.row(target.sessionId)).toBeNull();
    expect(refusal(await close(s, one.presented, target.secret)).category).toBe("unauthenticated");
    expect((await s.mint("mcp", one.presented, { kind: "active", secret: target.secret })).ok).toBe(false);
    expect(await s.admitted(() => failure(() => currentAuthority(active.context)))).toMatch(/^unauthenticated:/);
    // Unrelated rows, the expired one never presented included, are as they were.
    expect(await s.row(other.sessionId)).toEqual(otherRow);
    expect(await s.row(unused.sessionId)).toEqual(unusedRow);

    // T, then T - 1 through a restart: the observed expiry stays final; activation sweeps only what has expired.
    s.world.clock.now = idle - 1;
    await s.restart();
    expect(await s.row(target.sessionId)).toBeNull();
    expect(refusal(await renew(s, one.presented, target.secret)).category).toBe("unauthenticated");
    expect(refusal(await close(s, one.presented, target.secret)).category).toBe("unauthenticated");
    expect((await s.mint("mcp", one.presented, { kind: "active", secret: target.secret })).ok).toBe(false);
    expect(await s.row(target.sessionId)).toBeNull();
    expect(await s.row(unused.sessionId)).toBeNull();
    expect(await s.row(other.sessionId)).toEqual(otherRow);
    // The keyed open still replays the ID alone: a receipt, not a session.
    expect(only(await open(s, one.presented))).toEqual({ sessionId: target.sessionId });
    expect(await s.row(target.sessionId)).toBeNull();
    const still = await s.mint("mcp", two.presented, { kind: "active", secret: other.secret });
    if (!still.ok) throw new Error(still.error);
    expect(await s.admitted(() => currentAuthority(still.context).coordinationSession)).toEqual(sessionRef(other.sessionId, two));
    expect((await s.rows()).map(row => row.id)).toEqual([other.sessionId]);
  });

  it("repeated qualifying use within idle windows reaches the absolute limit exactly; a close just before it leaves only its repeat-close receipt until retainUntil", async () => {
    const { s, one, two } = await betterAuth();
    const used = opened(await open(s, one.presented));
    const renewing = opened(await open(s, two.presented, { idempotencyKey: "k-2" }));
    const limit = T0 + LIFETIME_MS, step = 50 * 60_000, first = T0 + 1_000;
    // Every 50 minutes, inside each idle window, across a restart: the deadline follows the idle window until the absolute limit caps it.
    for (let n = 0; n < 10; n++) {
      if (n === 5) await s.restart();
      const at = first + n * step;
      s.world.clock.now = at;
      expect(await s.use(used.sessionId)).toMatchObject({ firstUsedAt: first, lastActivityAt: at, expiresAt: Math.min(at + IDLE_MS, limit), closedAt: null });
      if (n === 0) await s.use(renewing.sessionId);
      else expect(only<CoordinationRenewResult>(await renew(s, two.presented, renewing.secret))).toEqual({ sessionId: renewing.sessionId, expiresAt: iso(Math.min(at + IDLE_MS, limit)) });
    }
    expect(first + 9 * step + IDLE_MS).toBeGreaterThan(limit);
    expect(await s.row(renewing.sessionId)).toMatchObject({ firstUsedAt: first, lastActivityAt: first, expiresAt: limit, closedAt: null });

    // Nothing passes the limit: a use two milliseconds before it and a renewal one millisecond before it keep the deadline.
    s.world.clock.now = limit - 2;
    expect(await s.use(used.sessionId)).toMatchObject({ lastActivityAt: limit - 2, expiresAt: limit });
    s.world.clock.now = limit - 1;
    const renewedRow = await s.row(renewing.sessionId);
    expect(only<CoordinationRenewResult>(await renew(s, two.presented, renewing.secret))).toEqual({ sessionId: renewing.sessionId, expiresAt: iso(limit) });
    expect(await s.row(renewing.sessionId)).toEqual(renewedRow);
    const receipt = only<CoordinationCloseResult>(await close(s, one.presented, used.secret));
    expect(receipt).toEqual({ sessionId: used.sessionId, closedAt: iso(limit - 1) });
    const closedRow = await s.row(used.sessionId);
    expect(closedRow).toMatchObject({ lastActivityAt: limit - 2, expiresAt: limit, closedAt: limit - 1, retainUntil: limit - 1 + RECEIPT_MS });
    expect(await s.row(renewing.sessionId)).toEqual(renewedRow);

    // At the limit: the open session is refused and its verified presentation deletes exactly its own row.
    s.world.clock.now = limit;
    expect(refusal(await renew(s, two.presented, renewing.secret))).toEqual(NOT_LIVE);
    expect(await s.row(renewing.sessionId)).toBeNull();
    expect(refusal(await close(s, two.presented, renewing.secret)).category).toBe("unauthenticated");
    expect(await s.row(used.sessionId)).toEqual(closedRow);

    // The closed session answers only its repeat close, unchanged, until its receipt's retention ends; across a restart.
    const onlyReceipt = async () => {
      expect(refusal(await renew(s, one.presented, used.secret))).toEqual(NOT_LIVE);
      expect((await s.mint("mcp", one.presented, { kind: "active", secret: used.secret })).ok).toBe(false);
      expect(only(await close(s, one.presented, used.secret))).toEqual(receipt);
      expect(await s.row(used.sessionId)).toEqual(closedRow);
    };
    await onlyReceipt();
    await s.restart();
    await onlyReceipt();
    s.world.clock.now = limit - 1 + RECEIPT_MS - 1;
    await onlyReceipt();

    // At retainUntil: refused, and the verified presentation of the elapsed receipt deletes it.
    s.world.clock.now = limit - 1 + RECEIPT_MS;
    expect(refusal(await close(s, one.presented, used.secret))).toEqual(NOT_LIVE);
    expect(await s.row(used.sessionId)).toBeNull();
    expect(refusal(await close(s, one.presented, used.secret)).category).toBe("unauthenticated");
    expect(refusal(await renew(s, one.presented, used.secret)).category).toBe("unauthenticated");
    expect(await s.rows()).toEqual([]);
  });
});

describe("coordination sessions over SQLite: a change between the effect and the final release", () => {
  it("an open whose new row is invalidated while staged delivers no secret; the keyed retry gets the ID alone", async () => {
    const { s, one } = await betterAuth();
    const first = await open(s, one.presented, {
      stage: async () => { await activateCoordinationSessions(s.current.store, "token", () => s.world.clock.now); },
    });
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
    const repeat = only<CoordinationCloseResult>(await close(s, one.presented, value.secret));
    expect(repeat).toEqual({ sessionId: value.sessionId, closedAt: iso(T0 + 1_000) });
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
    const receipt = only<CoordinationCloseResult>(competing.close!);
    expect(receipt).toEqual({ sessionId: value.sessionId, closedAt: iso(T0 + 2_000) });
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
    const receipt = only<CoordinationCloseResult>({ minted: null, ...left });
    expect(receipt).toEqual({ sessionId: value.sessionId, closedAt: iso(T0 + 1_000) });
    expect(only({ minted: null, ...right })).toEqual(receipt);
    const closedRow = await s.row(value.sessionId);
    expect(closedRow).toMatchObject({ closedAt: T0 + 1_000, retainUntil: T0 + 1_000 + RECEIPT_MS });

    s.world.clock.now = T0 + 1_000 + RECEIPT_MS - 1;
    expect(only(await close(s, one.presented, value.secret))).toEqual(receipt);
    expect(await s.row(value.sessionId)).toEqual(closedRow);
    expect(await s.records()).toEqual([expect.objectContaining({ operation_id: "coordination.open" })]);

    s.world.clock.now = T0 + 1_000 + RECEIPT_MS;
    expect(refusal(await close(s, one.presented, value.secret))).toEqual(NOT_LIVE);
    // The verified presentation of the elapsed receipt deleted it; nothing replaces it.
    expect(await s.row(value.sessionId)).toBeNull();
    expect(refusal(await renew(s, one.presented, value.secret)).category).not.toBe("delivered");
    expect(await s.rows()).toEqual([]);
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
    const receipt = only<CoordinationCloseResult>({ minted: null, ...await s.release(s.ops().close, closing) });
    expect(receipt).toEqual({ sessionId: value.sessionId, closedAt: iso(T0 + 1_000) });
    // The binding closed under a context minted while it was active: that context is no longer authority.
    expect(await s.admitted(() => failure(() => currentAuthority(active)))).toMatch(/^unauthenticated:/);
    expect(delivered(await s.release(s.ops().renew, active))).toEqual([]);

    await s.restart();
    expect(only(await open(s, presented(), {}, "api"))).toEqual({ sessionId: value.sessionId });
    expect(JSON.stringify(await s.records())).not.toContain(randomPart(value.secret));
  });
});

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthenticationMode, ListenerKind, PublicOperationError } from "@/shared/contracts/operations";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import type { CoordinationRow } from "@/server/infrastructure/sqlite/coordination-session-queries";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { AuthenticationService } from "@/server/modules/authentication";
import { resolveAppPaths, type AppPaths } from "@/server/paths";
import type { DatabaseAdmission } from "@/server/database-admission";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { AcceptedPath, PresentedCredentials } from "./acceptance";
import { createListenerBoundary, type AuthenticationContext, type CredentialVerifier } from "./authentication-context";
import { InstallationVerifier } from "./adapters/installation-verifier";
import { createCoordinationOperations } from "./coordination";
import { OperationError } from "./errors";
import { OperationRegistry, type AnyOperation } from "./operation";
import { A, createWorld, presented } from "./operations-fixture";
import { OperationRunner, type MutationReleaseOptions, type MutationReleaseResult } from "./runner";

/**
 * End-to-end fixture of the D1c-1 coordination operations over one real
 * installation: a temporary SQLite store under strict admission, its real
 * idempotency retention (keyed fingerprints, next-start repair), the
 * listener boundaries with their coordination presentation, the registered
 * `coordination.open/renew/close` and the runner's `mutationRelease`, all on
 * one manual clock. No transport is mounted. Test-only; production code never
 * imports it.
 *
 * Credentials: the anonymous and installation-token paths use the real
 * `InstallationVerifier` on the store's policy; agent and human credentials
 * come from the fixture verifier, registered without a coordination session
 * (the boundary, not a credential verifier, resolves a session). Credential
 * IDs follow the grammars step 59 stores.
 */

export const T0 = Date.parse("2026-12-19T12:00:00.000Z");
export const FIRST_USE_MS = 120_000;
export const IDLE_MS = 3_600_000;
export const LIFETIME_MS = 28_800_000;
export const RECEIPT_MS = 120_000;
/** `wcs_<lowercase UUID v4>_<64 lowercase hex>`; the UUID is the session ID. */
export const SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_([0-9a-f]{64})$/;
export const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
/** A public time, as milliseconds: the operations may release a number or an ISO instant. */
export const instant = (value: unknown): number => typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
/** An agent token verifier's credential ID (36 characters of lowercase hex and '-'). */
export const agentCredential = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
/** The coordination presentation a listener supplies beside the request's credentials. */
export type Presentation = { kind: "open" } | { kind: "active" | "close"; secret: string };
/** The listeners that may carry a coordination presentation; worker and offline never do. */
export type Served = Extract<ListenerKind, "api" | "mcp" | "unix">;
export type Operations = ReturnType<typeof createCoordinationOperations>;

const INSTALLATION_PATHS: ReadonlySet<AcceptedPath> = new Set<AcceptedPath>(["anonymous_installation", "installation_token"]);
const ACTOR = "local-cli";

/** One delivery callback call: what it received and whether it ran inside an admitted phase of the real gate. */
export interface Written { kind: "commit" | "refuse"; value: unknown; admitted: boolean }
export interface Attempt {
  /** The boundary's refusal at mint (`category:reason`), or null when a context was minted. */
  minted: string | null;
  result: MutationReleaseResult | null;
  writes: Written[];
  /** Every value `stage` received, in order. */
  staged: unknown[];
}
export interface ReleaseExtra extends Partial<Omit<MutationReleaseOptions<object>, "commit" | "refuse" | "stage">> {
  /** Runs outside admission, between the effect and the final release, as a buffering transport does. */
  stage?: (value: unknown) => Promise<void> | void;
  /** Make that callback record its call and then throw (a partial or lost write). */
  failing?: "commit" | "refuse";
}

const roots: string[] = [];
const closers: Array<() => void> = [];
/** Call from `afterEach`. */
export function cleanupCoordination(): void {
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
 */
export async function coordinationInstallation(mode: AuthenticationMode) {
  const location = paths();
  const world = createWorld({ now: T0 });
  const logs: unknown[] = [];
  const listeners: Record<Served, () => boolean> = { api: () => true, mcp: () => true, unix: () => true };
  let installationToken: string | null = null;

  async function owner() {
    const store = new SqliteStateStore(location.databasePath);
    closers.push(() => store.close());
    if (mode === "token" && installationToken === null) installationToken = new AuthenticationService(store).generateToken(ACTOR).token;
    const retention = await initializeOperationRetention({ store, now: () => world.clock.now,
      logs: { controller: (event: string, details?: Record<string, unknown>) => { logs.push({ event, details }); } } });
    if (!retention) throw new Error("retention unavailable");
    // Startup order of the controller: invalidation for the activated mode before any normal admission.
    await activateCoordinationSessions(store, mode);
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
      coordination: { store: sessions, now: () => world.clock.now },
    });
    const boundaries = { api: boundary("api"), mcp: boundary("mcp"), unix: boundary("unix") };
    const registry = new OperationRegistry();
    const created = createCoordinationOperations();
    const operations = { open: registry.register(created.open), renew: registry.register(created.renew), close: registry.register(created.close) } as Operations;
    const runtime = { ...world.runtime({ idempotency: retention.idempotency, fingerprintKey: retention.fingerprintKey }), admission: store.admission };
    const runner = new OperationRunner(runtime);
    /** A runner of this owner on another admission (an interleaving of the real gate). */
    const runnerOn = (admission: DatabaseAdmission) => new OperationRunner({ ...runtime, admission });
    return { store, database, sessions, boundaries, operations, runner, runnerOn };
  }

  const state = { current: await owner() };
  const admitted = <T>(read: () => T) => state.current.store.admission.run(read);

  /** Mints inside one admitted phase of the real gate; a boundary refusal is returned as `category:reason`. */
  const mint = (listener: Served, credentials: PresentedCredentials, presentation: Presentation) => admitted(() => {
    try {
      return { ok: true as const, context: state.current.boundaries[listener].mint(credentials, presentation) };
    } catch (error) {
      refusals.push(error);
      return { ok: false as const, error: error instanceof OperationError ? `${error.category}:${error.reason}` : "unexpected_error" };
    }
  });
  /** Every value a boundary threw, kept for the diagnostics scan. */
  const refusals: unknown[] = [];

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
  /** A qualifying use, as a mounted consumer records it at `now` (no D1c-1 operation does). */
  const use = (id: string) => admitted(() => state.current.sessions.use(state.current.sessions.read(id)!, world.clock.now));
  /** A close of the store and a new owner of the same database: a controller restart. */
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
export type CoordinationInstallation = Awaited<ReturnType<typeof coordinationInstallation>>;

/** The values delivered by `commit`, in order. */
export const delivered = (attempt: Pick<Attempt, "writes">) => attempt.writes.filter(write => write.kind === "commit").map(write => write.value);
/** The refusals written by `refuse`, in order. */
export const written = (attempt: Pick<Attempt, "writes">) => attempt.writes.filter(write => write.kind === "refuse").map(write => write.value as PublicOperationError);

/** The row `coordination.open` must have stored for a fresh session at `at`. */
export function freshRow(base: Pick<CoordinationRow, "id" | "verifier" | "installationId" | "policyGeneration" | "mode" | "listener" | "actorKind"
  | "accountId" | "path" | "credentialId" | "credentialGeneration">, at: number): CoordinationRow {
  return { ...base, generation: 1, createdAt: at, firstUsedAt: null, lastActivityAt: null, expiresAt: at + FIRST_USE_MS, closedAt: null, retainUntil: null };
}

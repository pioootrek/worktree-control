import { describe, expect, it, vi } from "vitest";
import type { ProjectWaitResult } from "@/shared/contracts/project-wait";
import type { AuthenticationContext, CoordinationSessionRef } from "./authentication-context";
import { OperationRegistry, type PhaseScope } from "./operation";
import { onProject } from "./requirements";
import { createWorld, credentialSession, P } from "./operations-fixture";
import { createProjectReads, MAX_PROJECT_REGISTRATIONS } from "./project-reads";
import { createProjectWait, PROJECT_WAIT_MAX_WAITERS, type ProjectWaitOperation, type ProjectWaitPorts, type ProjectWaitTick } from "./project-wait";
import { OperationRunner, type StreamItem } from "./runner";

/**
 * D3-3c: `project.wait` through the real runner over in-memory catalog,
 * placement, grants and resolver, and a wakeup pool double whose first read
 * resolves at once and later ones on `tick()`.
 */
const projectA = P("project-a"), projectB = P("project-b"), projectEmpty = P("project-empty");
const AT = "2026-11-16T00:00:00.000Z";
const SECRET = "secret-launch-flag";

interface Row {
  id: string; projectId: string | null; mappingVersion: number; name: string; repositoryPath: string; port: number; launchPreset: string;
  executable: string; argsJson: string; selectedWorktreePath: string | null;
  claim: { kind: string; principalId: string | null; reason?: string; claimId: string; holder: CoordinationSessionRef; worktreePath: string; expiresAt: number } | null;
}

const claim = (holder: CoordinationSessionRef): NonNullable<Row["claim"]> => ({
  kind: "agent", principalId: "holder-1", reason: "private reason", claimId: "b0000000-0000-4000-8000-000000000001",
  worktreePath: "/code/pinned", expiresAt: Date.parse(AT), holder,
});

const done = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });

/** Wakeup pool double: counts open sources and returns, records session keys. */
class FakePool {
  epoch = "epoch-1";
  refuse: "busy" | "closed" | null = null;
  readonly keys: string[] = [];
  readonly projects: string[] = [];
  open = 0;
  returns = 0;
  readonly #pending = new Set<{ resolve: (result: IteratorResult<void>) => void; reject: (error: Error) => void }>();

  openProject(projectId: string, sessionKey: string): AsyncIterableIterator<void> | "busy" | "closed" {
    if (this.refuse) return this.refuse;
    this.keys.push(sessionKey);
    this.projects.push(projectId);
    this.open++;
    const mine = new Set<{ resolve: (result: IteratorResult<void>) => void; reject: (error: Error) => void }>();
    let started = false, finished = false;
    const iterator: AsyncIterableIterator<void> = {
      next: () => {
        if (finished) return Promise.resolve<IteratorResult<void>>(done());
        if (!started) { started = true; return Promise.resolve<IteratorResult<void>>({ done: false, value: undefined }); }
        return new Promise<IteratorResult<void>>((resolve, reject) => {
          const read = { resolve, reject };
          mine.add(read); this.#pending.add(read);
        });
      },
      return: () => {
        if (!finished) {
          finished = true; this.open--; this.returns++;
          for (const read of mine) { this.#pending.delete(read); read.resolve(done()); }
          mine.clear();
        }
        return Promise.resolve(done());
      },
      [Symbol.asyncIterator]() { return iterator; },
    };
    return iterator;
  }
  /** One sampling period: every pending read wakes. */
  tick(): void {
    const reads = [...this.#pending];
    this.#pending.clear();
    for (const read of reads) read.resolve({ done: false, value: undefined });
  }
  /** Shutdown: pending reads reject with the pool's fixed message. */
  close(): void {
    const reads = [...this.#pending];
    this.#pending.clear();
    for (const read of reads) read.reject(new Error("STATUS_CLOSED"));
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
/** Whether `promise` settles within a few turns. */
async function settles(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  for (let turn = 0; turn < 5; turn++) await settle();
  return settled;
}

function fixture() {
  const world = createWorld();
  for (const id of [projectA, projectB, projectEmpty]) world.resolver.addProject(id);
  const projects = new Map<string, { id: string; name: string; status: string; revision: number }>();
  for (const id of [projectA, projectB, projectEmpty]) projects.set(id, { id, name: `Name ${id}`, status: "active", revision: 1 });
  const rows: Row[] = [];
  const placements = new Map<string, { phase: string; worktreePath: string | null; startedAt: string | null }>();
  let version = 0;
  const register = (id: string, projectId: string | null, extra: Partial<Row> = {}) => {
    rows.push({
      id, projectId, mappingVersion: ++version, name: id, repositoryPath: `/code/${id}`, port: 7000 + rows.length, launchPreset: "custom",
      executable: "node", argsJson: JSON.stringify([SECRET]), selectedWorktreePath: `/code/${id}`, claim: null, ...extra,
    });
    placements.set(id, { phase: "stopped", worktreePath: null, startedAt: null });
  };
  const row = (id: string) => rows.find(each => each.id === id)!;
  register("reg-a1", projectA);
  register("reg-a2", projectA);
  register("reg-b1", projectB);
  const catalog = {
    projects: vi.fn(() => [...projects.values()].map(project => ({ ...project }))),
    project: vi.fn((id: string) => { const project = projects.get(id); return project ? { ...project } : null; }),
    registrations: vi.fn((_now: string, projectId?: string) => rows.filter(each => projectId === undefined || each.projectId === projectId).map(each => ({ ...each }))),
    launches: () => ({}),
  };
  const placement = { statusSummary: vi.fn((id: string) => ({ ...placements.get(id)! })) };
  const pool = new FakePool();
  const ports: ProjectWaitPorts = { catalog, placement, pool };
  const definition = createProjectWait(ports);
  const scopes: PhaseScope[] = [];
  // The same definition, recording each opening phase's scope to call `wait.answer` with.
  const recording: ProjectWaitOperation = { ...definition, open: (input, scope) => { scopes.push(scope); return definition.open(input, scope); } };
  const registry = new OperationRegistry();
  const wait = registry.register(recording);
  const reads = createProjectReads({ catalog, placement, discovery: { discover: async () => [] } });
  const status = registry.register(reads.status);
  const runner = new OperationRunner(world.runtime());
  const grant = (accountId: ReturnType<typeof world.agent>["id"], role: "reader" | "operator", projectId = projectA) =>
    world.grants.grant({ accountId, role, scope: { kind: "project", projectId } });
  return { world, projects, rows, row, placements, register, catalog, placement, pool, ports, definition, wait, status, runner, scopes, grant };
}
type Fixture = ReturnType<typeof fixture>;

async function open(f: Fixture, context: AuthenticationContext, input: Record<string, unknown>, signal?: AbortSignal) {
  const opened = await f.runner.stream(f.wait, context, input, { signal });
  if (!opened.ok) throw new Error(JSON.stringify(opened.error));
  return opened.events;
}
type Item = StreamItem<ProjectWaitResult>;
async function first(f: Fixture, context: AuthenticationContext, cursor = "unobserved", projectId: string = projectA) {
  const events = await open(f, context, { projectId, cursor });
  const item = await events.next();
  await events.return!();
  expect(item.done).toBe(false);
  return (item.value as Item);
}
/** The final answer for `cursor`, from the scope of a freshly opened (and at once returned) wait. */
async function answer(f: Fixture, context: AuthenticationContext, cursor: string, projectId: string = projectA) {
  const events = await open(f, context, { projectId, cursor });
  const scope = f.scopes.at(-1)!;
  await events.return!();
  return f.definition.wait.answer({ projectId: P(projectId), cursor, timeoutMs: 10_000 }, scope);
}
const eventOf = (item: Item) => { if (!("event" in item)) throw new Error(JSON.stringify(item)); return item.event; };
const changedOf = (item: Item) => {
  const event = eventOf(item);
  if (!event.changed) throw new Error("unchanged");
  return event;
};

describe("project.wait definition", () => {
  it("is a bounded stream on project:read, excluded from the worker listener and offline contexts", () => {
    const f = fixture();
    expect(f.definition).toMatchObject({ id: "project.wait", kind: "stream", excludedListeners: ["worker", "offline"] });
    expect(f.definition.requirement).toEqual({ require: onProject("project:read", "project") });
    expect(f.definition.wait.maxWaiters).toBe(PROJECT_WAIT_MAX_WAITERS);
    expect(PROJECT_WAIT_MAX_WAITERS).toBe(16);
    expect(f.definition.wait.timeoutMs({ projectId: projectA, cursor: "c", timeoutMs: 1234 })).toBe(1234);
    expect(f.definition.parse({ projectId: projectA, cursor: "x" })).toEqual({ projectId: projectA, cursor: "x", timeoutMs: 10_000 });
    for (const raw of [{ projectId: projectA }, { projectId: projectA, cursor: "x", timeoutMs: 20_001 }, { projectId: projectA, cursor: "x", idempotencyKey: "k" }, null]) {
      let refusal: unknown = null;
      try { f.definition.parse(raw); } catch (error) { refusal = error; }
      expect(refusal).toMatchObject({ category: "invalid_request", reason: "invalid_project_wait" });
    }
    expect(() => createProjectWait({ ...f.ports, pool: {} as never })).toThrow(TypeError);
  });

  it("refuses a worker caller before parsing", async () => {
    const f = fixture();
    const worker = f.world.installation("worker").context;
    expect(await f.runner.stream(f.wait, worker, { projectId: projectA, cursor: "x" })).toMatchObject({ ok: false, error: { category: "not_found", reason: "operation_not_registered" } });
    expect(f.pool.open).toBe(0);
  });
});

describe("seed and timeout", () => {
  it("answers a never-issued cursor at once with a fresh cursor and the first compact status page", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const event = changedOf(await first(f, alice.context));
    expect(event).toEqual({
      projectId: projectA, epoch: "epoch-1", cursor: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), retryAfterMs: 1000, changed: true,
      status: {
        projectId: projectA, name: "Name project-a", status: "active", revision: 1, writable: false, compact: true, registrationsTruncated: false,
        registrations: [
          { registrationId: "reg-a1", name: "reg-a1", port: 7000, phase: "stopped", worktreePath: "/code/reg-a1", claim: "none", mappingVersion: 1 },
          { registrationId: "reg-a2", name: "reg-a2", port: 7001, phase: "stopped", worktreePath: "/code/reg-a2", claim: "none", mappingVersion: 2 },
        ],
      },
    });
    // The page equals compact project.status for the same caller.
    const compact = await f.runner.run(f.status, alice.context, { projectId: projectA, compact: true });
    expect(compact).toEqual({ ok: true, replayed: false, value: event.status });
    expect(f.pool.open).toBe(0);
  });

  it("issues the same cursor for an unchanged state and sends no snapshot without a change", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const cursor = changedOf(await first(f, alice.context)).cursor;
    expect(changedOf(await first(f, alice.context)).cursor).toBe(cursor);

    const events = await open(f, alice.context, { projectId: projectA, cursor, timeoutMs: 40 });
    const pending = events.next();
    f.pool.tick(); await settle(); f.pool.tick();
    // Unchanged wakeups are withheld; at the timeout the stream ends or answers unchanged, never with a snapshot.
    const items: Item[] = [];
    for (let result = await pending; !result.done; result = await events.next()) items.push(result.value as Item);
    expect(items.length).toBeLessThanOrEqual(1);
    for (const item of items) expect(eventOf(item)).toEqual({ projectId: projectA, epoch: "epoch-1", cursor, retryAfterMs: 2000, changed: false });
    expect(f.pool.open).toBe(0);
    expect(f.pool.returns).toBe(f.pool.keys.length);
  });

  it("answers the final decision freshly: unchanged carries no status, a late change carries the page", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const seeded = changedOf(await first(f, alice.context));
    const scope = f.scopes.at(-1)!;
    const input = { projectId: projectA, cursor: seeded.cursor, timeoutMs: 10_000 };
    const unchanged = f.definition.wait.answer(input, scope);
    expect(unchanged).toEqual({ projectId: projectA, epoch: "epoch-1", cursor: seeded.cursor, retryAfterMs: 2000, changed: false });
    expect(Object.keys(unchanged)).not.toContain("status");
    // Fresh objects each time.
    expect(f.definition.wait.answer(input, scope)).not.toBe(unchanged);

    f.row("reg-a2").port = 7999;
    const late = f.definition.wait.answer(input, scope);
    expect(late).toMatchObject({ changed: true, retryAfterMs: 1000, status: { registrations: [{ port: 7000 }, { port: 7999 }] } });
    expect(late.cursor).not.toBe(seeded.cursor);
  });

  it("starts a new cursor in a new epoch", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const before = changedOf(await first(f, alice.context));
    f.pool.epoch = "epoch-2";
    const after = changedOf(await first(f, alice.context, before.cursor));
    expect(after.epoch).toBe("epoch-2");
    expect(after.cursor).not.toBe(before.cursor);
  });
});

describe("what moves the cursor", () => {
  async function waitFor(f: Fixture, context: AuthenticationContext, cursor: string, change: () => void) {
    const events = await open(f, context, { projectId: projectA, cursor, timeoutMs: 20_000 });
    const pending = events.next();
    expect(await settles(pending)).toBe(false);
    change();
    f.pool.tick();
    const woke = await settles(pending);
    await events.return!();
    return woke ? (await pending).value as Item | undefined : null;
  }

  it("uses the decision time in both observations and hashes only the caller's compact claim projection", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "operator");
    const active = claim(alice.session);
    f.row("reg-a1").claim = active;
    const event = changedOf(await first(f, alice.context));
    const scope = f.scopes.at(-1)!;
    expect(event.status.registrations[0]).toMatchObject({ claim: "own", claimWorktreePath: active.worktreePath, worktreePath: "/code/reg-a1" });
    const compact = await f.runner.run(f.status, alice.context, { projectId: projectA, compact: true });
    expect(compact).toEqual({ ok: true, replayed: false, value: event.status });
    const serialized = JSON.stringify(event);
    for (const secret of [alice.session.id, active.claimId, "ownClaim", "claimHolder", "expiresAt", "forceReleaseClaimId"]) {
      expect(serialized).not.toContain(secret);
    }
    const input = { projectId: projectA, cursor: event.cursor, timeoutMs: 1000 };
    const tick: ProjectWaitTick = { input, binding: f.pool.keys[0] };
    f.world.clock.now++;
    active.expiresAt += 30_000;
    f.catalog.registrations.mockClear();
    expect(f.definition.projectEvent(tick, scope.release)).toBeNull();
    expect(f.definition.wait.answer(input, scope)).toMatchObject({ changed: false, cursor: event.cursor });
    expect(f.catalog.registrations.mock.calls).toEqual(Array(2).fill([new Date(scope.now).toISOString(), projectA]));
    active.worktreePath = "/code/moved";
    const moved = changedOf(await first(f, alice.context, event.cursor));
    expect(moved.status.registrations[0]).toMatchObject({ claim: "own", claimWorktreePath: "/code/moved" });
    active.holder = credentialSession(alice.session.id, "agent_token", "different-token");
    const changed = changedOf(await first(f, alice.context, moved.cursor));
    expect(changed.status.registrations[0].claim).toBe("other");
    const after = await f.runner.run(f.status, alice.context, { projectId: projectA, compact: true });
    expect(after).toEqual({ ok: true, replayed: false, value: changed.status });
  });

  it("rejects malformed or expired catalog instances before projection", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    for (const invalid of [{ claimId: "bad" }, { worktreePath: "relative" }, { kind: "human" }, { expiresAt: f.world.clock.now },
      { holder: { ...alice.session, generation: 0 } }]) {
      f.row("reg-a1").claim = { ...claim(alice.session), ...invalid };
      expect(await f.runner.run(f.status, alice.context, { projectId: projectA, compact: true }))
        .toMatchObject({ ok: false, error: { category: "internal", reason: "invalid_stored_registration" } });
    }
  });

  it("ignores launch commands, holder identity, claim reasons, start times and other projects", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const cursor = changedOf(await first(f, alice.context)).cursor;
    f.row("reg-a1").claim = claim(credentialSession("another-session", "agent_token", "holder-token"));
    const claimed = changedOf(await first(f, alice.context, cursor));
    expect(claimed.status.registrations[0]).toMatchObject({ claim: "other" });

    const hidden = [
      () => { f.row("reg-a1").argsJson = JSON.stringify(["another-secret"]); f.row("reg-a1").executable = "deno"; },
      () => { f.row("reg-a1").claim = { ...claim(credentialSession("other-tab", "provider_session", "holder-cookie")),
        kind: "human", principalId: "holder-2", reason: "another private reason" }; },
      () => { f.placements.set("reg-a2", { phase: "stopped", worktreePath: "/elsewhere", startedAt: AT }); },
      () => { f.row("reg-a1").repositoryPath = "/moved/repository"; },
      () => { f.row("reg-b1").port = 7555; f.projects.get(projectB)!.revision = 9; },
      () => { f.world.clock.now += 60_000; },
    ];
    for (const change of hidden) expect(await waitFor(f, alice.context, claimed.cursor, change)).toBeNull();
    const serialized = JSON.stringify(claimed);
    for (const secret of [SECRET, "holder-1", "private reason", "\"node\"", AT]) expect(serialized).not.toContain(secret);
    expect(Object.keys(claimed.status.registrations[0]).sort()).toEqual(["claim", "claimWorktreePath", "mappingVersion", "name", "phase", "port", "registrationId", "worktreePath"]);
  });

  it("wakes on a change to the compact projection, including a running worktree", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const seeded = changedOf(await first(f, alice.context));
    const woke = await waitFor(f, alice.context, seeded.cursor, () => f.placements.set("reg-a1", { phase: "running", worktreePath: "/code/feature", startedAt: AT }));
    const event = changedOf(woke!);
    expect(event.status.registrations[0]).toMatchObject({ phase: "running", worktreePath: "/code/feature" });
    expect(event.status.registrations[0]).not.toHaveProperty("startedAt");
  });

  it("wakes on a change beyond the first page of 16 registrations", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    for (let index = 3; index <= MAX_PROJECT_REGISTRATIONS + 1; index++) f.register(`reg-a${String(index).padStart(2, "0")}`, projectA);
    const seeded = changedOf(await first(f, alice.context));
    expect(seeded.status.registrations).toHaveLength(MAX_PROJECT_REGISTRATIONS);
    expect(seeded.status.registrationsTruncated).toBe(true);
    const last = f.rows.filter(row => row.projectId === projectA).map(row => row.id).sort().at(-1)!;
    expect(seeded.status.registrations.map(entry => entry.registrationId)).not.toContain(last);

    const woke = changedOf((await waitFor(f, alice.context, seeded.cursor, () => { f.row(last).name = "renamed"; }))!);
    expect(woke.cursor).not.toBe(seeded.cursor);
    // The first page is unchanged; the caller reads the rest through project.status.
    expect(woke.status).toEqual(seeded.status);
    const rest = await f.runner.run(f.status, alice.context, { projectId: projectA, compact: true, afterRegistrationId: seeded.status.registrations.at(-1)!.registrationId });
    expect(rest).toMatchObject({ ok: true, value: { registrations: [{ registrationId: last, name: "renamed" }], registrationsTruncated: false } });
  });

  it("observes an empty project", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader", projectEmpty);
    const event = changedOf(await first(f, alice.context, "unobserved", projectEmpty));
    expect(event.status).toMatchObject({ projectId: projectEmpty, registrations: [], registrationsTruncated: false });
    expect(f.definition.wait.answer({ projectId: projectEmpty, cursor: event.cursor, timeoutMs: 1 }, f.scopes.at(-1)!)).toMatchObject({ changed: false });
  });

  it("wakes on retirement and reassignment of registrations and on archiving", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    let cursor = changedOf(await first(f, alice.context)).cursor;
    // Moved to another project, with a new mapping version.
    let event = changedOf((await waitFor(f, alice.context, cursor, () => { const row = f.row("reg-a2"); row.projectId = projectB; row.mappingVersion = 50; }))!);
    expect(event.status.registrations.map(entry => entry.registrationId)).toEqual(["reg-a1"]);
    cursor = event.cursor;
    // Detached.
    event = changedOf((await waitFor(f, alice.context, cursor, () => { f.rows.splice(f.rows.indexOf(f.row("reg-a1")), 1); }))!);
    expect(event.status.registrations).toEqual([]);
    cursor = event.cursor;
    // Archived.
    event = changedOf((await waitFor(f, alice.context, cursor, () => { const project = f.projects.get(projectA)!; project.status = "archived"; project.revision = 2; }))!);
    expect(event.status).toMatchObject({ status: "archived", revision: 2 });
  });
});

describe("caller binding", () => {
  it("binds cursors to the coordination session and passes the pool a namespaced fixed-length key", async () => {
    const f = fixture();
    const alice = f.world.agent("alice"), bob = f.world.agent("bob");
    f.grant(alice.id, "reader"); f.grant(bob.id, "reader");
    const cursor = changedOf(await first(f, alice.context)).cursor;
    // Under Alice's first session, still current, her own cursor answers unchanged.
    expect(f.definition.wait.answer({ projectId: projectA, cursor, timeoutMs: 1 }, f.scopes[0])).toMatchObject({ changed: false });
    // Registering the credential again rotates it to a new session of the same account; the account's grant stays.
    const again = f.world.agent("alice");
    expect(again.id).toBe(alice.id);
    expect(again.session.id).not.toBe(alice.session.id);
    expect(f.world.grants.grantsFor(alice.id)).toMatchObject([{ accountId: alice.id, role: "reader" }]);
    expect(changedOf(await first(f, again.context, cursor)).cursor).not.toBe(cursor);
    expect(changedOf(await first(f, bob.context, cursor)).cursor).not.toBe(cursor);

    const [aliceKey, againKey, bobKey] = f.pool.keys;
    expect(aliceKey).toMatch(/^project\.wait:session:[A-Za-z0-9_-]{43}$/);
    expect(new Set([aliceKey, againKey, bobKey]).size).toBe(3);
    for (const key of f.pool.keys) for (const text of [alice.session.id, again.session.id, bob.session.id, "alice", "bob", "token-"]) expect(key).not.toContain(text);
  });

  it("falls back to the durable principal without a session", async () => {
    const f = fixture();
    const operator = f.world.operator();
    const event = changedOf(await first(f, operator));
    expect(event.status.writable).toBe(true);
    expect(f.pool.keys).toEqual([expect.stringMatching(/^project\.wait:principal:[A-Za-z0-9_-]{43}$/)]);
    // Another operator context shares the principal binding, so its cursor matches.
    expect(await answer(f, f.world.operator(), event.cursor)).toMatchObject({ changed: false });
  });
});

describe("authority during the wait", () => {
  it("wakes when writable changes and the cursor differs per role", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const reader = changedOf(await first(f, alice.context));
    expect(reader.status.writable).toBe(false);
    const events = await open(f, alice.context, { projectId: projectA, cursor: reader.cursor });
    const pending = events.next();
    expect(await settles(pending)).toBe(false);
    f.grant(alice.id, "operator");
    f.pool.tick();
    const woke = changedOf((await pending).value as Item);
    expect(woke.status.writable).toBe(true);
    expect(woke.cursor).not.toBe(reader.cursor);
    expect(await events.next()).toEqual({ done: true, value: undefined });
  });

  it("withholds the cursor and every status field after revocation, at an event and at the final answer", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const seeded = changedOf(await first(f, alice.context));
    const events = await open(f, alice.context, { projectId: projectA, cursor: seeded.cursor });
    const pending = events.next();
    expect(await settles(pending)).toBe(false);
    f.world.grants.revokeAll(alice.id);
    f.row("reg-a1").port = 7444;
    f.pool.tick();
    const item = (await pending).value as Item;
    expect(item).toEqual({ error: expect.objectContaining({ category: "not_found", reason: "resource_not_found" }) });
    expect(JSON.stringify(item)).not.toMatch(/cursor|epoch|registrations|reg-a1/);
    expect(await events.next()).toEqual({ done: true, value: undefined });
    expect(f.pool.open).toBe(0);
    expect(await f.runner.stream(f.wait, alice.context, { projectId: projectA, cursor: seeded.cursor })).toMatchObject({ ok: false, error: { category: "not_found" } });
  });

  it("ends with a refusal when the project mapping changes during the wait", async () => {
    const f = fixture();
    const alice = f.world.agent("alice");
    f.grant(alice.id, "reader");
    const seeded = changedOf(await first(f, alice.context));
    const events = await open(f, alice.context, { projectId: projectA, cursor: seeded.cursor });
    const pending = events.next();
    expect(await settles(pending)).toBe(false);
    f.world.resolver.removeProject(projectA).addProject(projectA);
    f.pool.tick();
    const item = (await pending).value as Item;
    expect(item).toHaveProperty("error");
    expect(JSON.stringify(item)).not.toMatch(/cursor|epoch|registrations/);
    expect(f.pool.open).toBe(0);
  });
});

describe("corrupt data", () => {
  it("ends with one internal error item and no state when a stored row or placement is malformed", async () => {
    const corruptions: [string, (f: Fixture) => void][] = [
      ["arguments", f => { f.row("reg-a2").argsJson = "{not json"; }],
      ["parent of another project", f => { f.catalog.registrations.mockImplementation(() => f.rows.map(row => ({ ...row, projectId: projectB }))); }],
      ["placement phase", f => { f.placements.set("reg-a1", { phase: "exploded", worktreePath: null, startedAt: null }); }],
      ["project revision", f => { f.projects.get(projectA)!.revision = 0; }],
      ["epoch", f => { f.pool.epoch = ""; }],
    ];
    for (const [name, corrupt] of corruptions) {
      const f = fixture();
      const alice = f.world.agent("alice");
      f.grant(alice.id, "reader");
      const seeded = changedOf(await first(f, alice.context));
      const events = await open(f, alice.context, { projectId: projectA, cursor: seeded.cursor });
      const pending = events.next();
      expect(await settles(pending), name).toBe(false);
      corrupt(f);
      f.pool.tick();
      const item = (await pending).value as Item;
      expect(item, name).toEqual({ error: expect.objectContaining({ category: "internal" }) });
      expect(JSON.stringify(item), name).not.toMatch(/cursor|registrations|not json|exploded/);
      expect(await events.next(), name).toEqual({ done: true, value: undefined });
      expect(f.pool.open, name).toBe(0);
    }
  });
});

describe("source cleanup and capacity", () => {
  it("forwards return() to the pool at once while a read is pending", async () => {
    const f = fixture();
    const operator = f.world.operator();
    await first(f, operator);
    const scope = f.scopes[0];
    const source = f.definition.open({ projectId: projectA, cursor: "c", timeoutMs: 10 }, scope)[Symbol.asyncIterator]() as AsyncIterableIterator<ProjectWaitTick>;
    const tick = await source.next();
    expect(tick).toEqual({ done: false, value: { input: { projectId: projectA, cursor: "c", timeoutMs: 10 }, binding: expect.stringMatching(/^project\.wait:principal:/) } });
    expect(Object.keys((tick as IteratorYieldResult<ProjectWaitTick>).value).sort()).toEqual(["binding", "input"]);
    const pending = source.next();
    expect(await settles(pending)).toBe(false);
    expect(f.pool.open).toBe(1);
    await expect(source.return!()).resolves.toEqual(done());
    expect(f.pool.open).toBe(0);
    await expect(pending).resolves.toEqual(done());
    await expect(source.return!()).resolves.toEqual(done());
    expect(f.pool.returns).toBe(2);
  });

  it("releases the source on abort and frees the slot for another request", async () => {
    const f = fixture();
    const operator = f.world.operator();
    const abort = new AbortController();
    const seeded = changedOf(await first(f, operator));
    const events = await open(f, operator, { projectId: projectA, cursor: seeded.cursor }, abort.signal);
    const pending = events.next();
    expect(await settles(pending)).toBe(false);
    // An independent admitted operation runs while the wait is idle.
    expect(await f.runner.run(f.status, operator, { projectId: projectA, compact: true })).toMatchObject({ ok: true });
    abort.abort();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(f.pool.open).toBe(0);
    expect(await answer(f, operator, seeded.cursor)).toMatchObject({ changed: false });
  });

  it("refuses the 17th open wait before admission, and maps pool refusals", async () => {
    const f = fixture();
    const operator = f.world.operator();
    const seeded = changedOf(await first(f, operator));
    const streams: AsyncIterableIterator<Item>[] = [];
    for (let index = 0; index < PROJECT_WAIT_MAX_WAITERS; index++) {
      const events = await open(f, operator, { projectId: projectA, cursor: seeded.cursor });
      void events.next();
      streams.push(events);
    }
    const opened = f.pool.keys.length;
    expect(await f.runner.stream(f.wait, operator, { projectId: projectA, cursor: seeded.cursor }))
      .toEqual({ ok: false, error: { category: "busy", status: 503, reason: "too_many_waiters", retry: "retry", effect: null } });
    expect(f.pool.keys).toHaveLength(opened);
    await streams.pop()!.return!();
    const freed = await open(f, operator, { projectId: projectA, cursor: seeded.cursor });
    await freed.return!();
    for (const events of streams) await events.return!();
    expect(f.pool.open).toBe(0);

    f.pool.refuse = "busy";
    expect(await f.runner.stream(f.wait, operator, { projectId: projectA, cursor: "x" })).toMatchObject({ ok: false, error: { category: "busy", reason: "too_many_waiters", retry: "retry" } });
    f.pool.refuse = "closed";
    expect(await f.runner.stream(f.wait, operator, { projectId: projectA, cursor: "x" })).toMatchObject({ ok: false, error: { category: "unavailable", reason: "wait_unavailable", retry: "retry" } });
  });

  it("ends with unavailable when the pool closes during the wait, without its message", async () => {
    const f = fixture();
    const operator = f.world.operator();
    const seeded = changedOf(await first(f, operator));
    const events = await open(f, operator, { projectId: projectA, cursor: seeded.cursor });
    const pending = events.next();
    expect(await settles(pending)).toBe(false);
    f.pool.close();
    const item = (await pending).value as Item;
    expect(item).toEqual({ error: { category: "unavailable", status: 503, reason: "wait_unavailable", retry: "retry", effect: null } });
    expect(await events.next()).toEqual({ done: true, value: undefined });
  });
});

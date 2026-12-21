import { afterEach, describe, expect, it, vi } from "vitest";

import { StatusService } from "./status-service";
import { STATUS_WAIT_CANCELLED, STATUS_WAIT_CLOSED, StatusWaitPool } from "./status-wait-pool";

const DONE = { done: true, value: undefined };
const WAKE = { done: false, value: undefined };
const EMPTY = { waiters: 0, legacyWaiters: 0, projectWaiters: 0, targets: 0, samplerTimers: 0 };

type StatusStore = ConstructorParameters<typeof StatusService>[0];
type StatusProcesses = ConstructorParameters<typeof StatusService>[1];

/** A legacy run-wait service on the given pool; runs never change. */
function legacy(pool?: StatusWaitPool) {
  const store = {
    getProject: vi.fn(() => undefined),
    getEffectiveReservation: vi.fn(() => null),
    getTestRunStatus: vi.fn((id: string) => ({
      id, projectId: "project", presetId: "node:test", worktreePath: "/code/web", worktreeHead: null,
      phase: "running", queuePosition: null, queuedAt: "2026-12-01T00:00:00.000Z",
      startedAt: null, finishedAt: null, exitCode: null, signal: null, error: null,
      source: { attribution: "unknown", queueComparison: "unknown", executionComparison: "unknown", processOutcome: null, reasonCodes: [] },
    })),
    countTestRuns: vi.fn(() => 0),
    getTestQueueSettings: vi.fn(() => ({ limit: 1 })),
  };
  const processes = { statusSummary: vi.fn(), logTail: vi.fn() };
  const service = new StatusService(store as unknown as StatusStore, processes as unknown as StatusProcesses,
    () => ({ enabled: true, limit: 2, used: 0, available: 2, holders: [] }), () => ({ limit: 1, running: 0, queued: 0 }), pool);
  const wait = (runId: string, session: string, signal?: AbortSignal) =>
    service.wait({ kind: "run", id: runId }, service.test(runId).cursor, session, 20_000, signal);
  return { service, store, wait };
}

function open(pool: StatusWaitPool, projectId: string, session: string): AsyncIterableIterator<void> {
  const wait = pool.openProject(projectId, session);
  if (typeof wait === "string") throw new Error(`unexpected ${wait}`);
  return wait;
}

afterEach(() => vi.useRealTimers());

describe("StatusWaitPool", () => {
  it("is constructible alone and is the one pool behind StatusService", () => {
    const pool = new StatusWaitPool();
    expect(pool.epoch).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(pool.diagnostics()).toEqual(EMPTY);
    const { service } = legacy(pool);
    expect(service.waitPool).toBe(pool);
    expect(service.epoch).toBe(pool.epoch);
    const own = legacy().service;
    expect(own.waitPool).toBeInstanceOf(StatusWaitPool);
    expect(own.epoch).toBe(own.waitPool.epoch);
    expect(own.epoch).not.toBe(pool.epoch);
  });

  it("wakes at once, then about once a second, and return() settles a pending read and leaves no timer", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const wait = open(pool, "project", "session");
    expect(vi.getTimerCount()).toBe(0);
    await expect(wait.next()).resolves.toEqual(WAKE);
    let woke = false;
    const second = wait.next().then(result => { woke = true; return result; });
    expect(pool.diagnostics()).toEqual({ ...EMPTY, waiters: 1, projectWaiters: 1, targets: 1, samplerTimers: 1 });
    await vi.advanceTimersByTimeAsync(999);
    expect(woke).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(second).resolves.toEqual(WAKE);
    // Nobody waits for a tick now: the shared timer stops.
    expect(vi.getTimerCount()).toBe(0);

    const third = wait.next();
    expect(vi.getTimerCount()).toBe(1);
    await expect(wait.return!()).resolves.toEqual(DONE);
    await expect(third).resolves.toEqual(DONE);
    expect(pool.diagnostics()).toEqual(EMPTY);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(wait.next()).resolves.toEqual(DONE);
    await expect(wait.return!()).resolves.toEqual(DONE);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("frees a slot exactly once however often it is returned or cancelled", async () => {
    const pool = new StatusWaitPool();
    const waits = Array.from({ length: 4 }, (_, index) => open(pool, `project-${index}`, "session"));
    expect(pool.openProject("project-0", "session")).toBe("busy");
    await waits[0]!.return!();
    await waits[0]!.return!();
    pool.cancelSession("other");
    expect(pool.diagnostics("session")).toEqual({ waiters: 3, legacyWaiters: 0, projectWaiters: 3 });
    const replacement = open(pool, "project-0", "session");
    expect(pool.openProject("project-0", "session")).toBe("busy");
    pool.cancelSession("session");
    await waits[1]!.return!();
    await expect(replacement.next()).rejects.toThrow(STATUS_WAIT_CANCELLED);
    expect(pool.diagnostics()).toEqual(EMPTY);
  });

  it("applies the four-per-session limit across legacy run waits and project waits", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { service, wait } = legacy(pool);
    const runs = [wait("run-a", "session"), wait("run-b", "session")];
    const projects = [open(pool, "project-a", "session"), open(pool, "project-b", "session")];
    expect(pool.openProject("project-c", "session")).toBe("busy");
    await expect(wait("run-c", "session")).resolves.toMatchObject({ changed: false, errorCode: "status_wait_busy", retryAfterMs: 2_000 });
    expect(pool.diagnostics("session")).toEqual({ waiters: 4, legacyWaiters: 2, projectWaiters: 2 });
    expect(service.diagnostics("session")).toEqual({ waiters: 4, waiterTimers: 2 });
    expect(service.diagnostics()).toEqual({ waiters: 4, waiterTimers: 2, targets: 4, samplerTimers: 1 });

    // Another session is unaffected; an aborted run wait frees its slot at once.
    const abort = new AbortController();
    const otherRun = wait("run-a", "other", abort.signal);
    const otherProject = open(pool, "project-a", "other");
    expect(pool.diagnostics()).toMatchObject({ waiters: 6, targets: 4 });
    const aborted = expect(otherRun).rejects.toThrow(STATUS_WAIT_CANCELLED);
    abort.abort();
    expect(pool.diagnostics("other")).toEqual({ waiters: 1, legacyWaiters: 0, projectWaiters: 1 });
    await aborted;
    const cancelled = runs.map(run => expect(run).rejects.toThrow(STATUS_WAIT_CANCELLED));
    service.cancelSession("session");
    await Promise.all(cancelled);
    for (const project of projects) await expect(project.next()).rejects.toThrow(STATUS_WAIT_CANCELLED);
    expect(pool.diagnostics()).toEqual({ ...EMPTY, waiters: 1, projectWaiters: 1, targets: 1 });
    await otherProject.return!();
    expect(pool.diagnostics()).toEqual(EMPTY);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds all waits to 128 slots across sessions and target kinds", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { wait } = legacy(pool);
    const projects = Array.from({ length: 127 }, (_, index) => open(pool, `project-${index % 63}`, `session-${Math.floor(index / 4)}`));
    const run = wait("run", "legacy");
    expect(pool.diagnostics()).toEqual({ waiters: 128, legacyWaiters: 1, projectWaiters: 127, targets: 64, samplerTimers: 1 });
    expect(pool.openProject("project-0", "fresh")).toBe("busy");
    await expect(wait("run", "fresh")).resolves.toMatchObject({ errorCode: "status_wait_busy" });
    await projects[0]!.return!();
    const replacement = open(pool, "project-0", "fresh");
    expect(pool.openProject("project-1", "fresh-2")).toBe("busy");
    const settled = expect(run).rejects.toThrow(STATUS_WAIT_CLOSED);
    pool.close();
    await settled;
    await expect(replacement.next()).rejects.toThrow(STATUS_WAIT_CLOSED);
    expect(pool.diagnostics()).toEqual(EMPTY);
  });

  it("bounds distinct targets to 64 across kinds, counting a run and a project with one ID apart", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { service, wait } = legacy(pool);
    const projects = Array.from({ length: 62 }, (_, index) => open(pool, `shared-${index}`, `session-${Math.floor(index / 4)}`));
    const runs = [wait("shared-0", "legacy")];
    expect(pool.diagnostics().targets).toBe(63);
    projects.push(open(pool, "project-last", "late"));
    expect(pool.diagnostics().targets).toBe(64);
    expect(pool.openProject("project-new", "fresh")).toBe("busy");
    await expect(wait("run-new", "fresh")).resolves.toMatchObject({ errorCode: "status_wait_busy" });
    // Joining an existing target needs no new target slot.
    projects.push(open(pool, "shared-1", "fresh"));
    runs.push(wait("shared-0", "fresh"));
    expect(pool.diagnostics()).toMatchObject({ waiters: 66, targets: 64 });
    const settled = Promise.allSettled(runs);
    service.close();
    expect((await settled).map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(pool.diagnostics()).toEqual(EMPTY);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shutdown frees every slot synchronously and tells each waiter the source closed", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { service, wait } = legacy(pool);
    const project = open(pool, "project", "session");
    await project.next();
    const pending = expect(project.next()).rejects.toThrow(STATUS_WAIT_CLOSED);
    const idle = open(pool, "project", "other");
    const run = expect(wait("run", "session")).rejects.toThrow(STATUS_WAIT_CLOSED);
    service.close();
    expect(pool.closed).toBe(true);
    expect(pool.diagnostics()).toEqual(EMPTY);
    expect(service.diagnostics()).toEqual({ waiters: 0, waiterTimers: 0, targets: 0, samplerTimers: 0 });
    expect(vi.getTimerCount()).toBe(0);
    await pending;
    await run;
    await expect(idle.next()).rejects.toThrow(STATUS_WAIT_CLOSED);
    await expect(idle.next()).rejects.toThrow(STATUS_WAIT_CLOSED);
    await expect(idle.return!()).resolves.toEqual(DONE);
    await expect(idle.next()).resolves.toEqual(DONE);
    expect(pool.openProject("project", "session")).toBe("closed");
    await expect(wait("run", "session")).rejects.toThrow(STATUS_WAIT_CLOSED);
    pool.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels one session's legacy and project waits only", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { service, wait } = legacy(pool);
    const mine = open(pool, "project", "session");
    await mine.next();
    const minePending = expect(mine.next()).rejects.toThrow(STATUS_WAIT_CANCELLED);
    const mineRun = expect(wait("run", "session")).rejects.toThrow(STATUS_WAIT_CANCELLED);
    const theirs = open(pool, "project", "other");
    const theirsRun = wait("run", "other");
    pool.cancelSession("session");
    expect(pool.diagnostics()).toEqual({ waiters: 2, legacyWaiters: 1, projectWaiters: 1, targets: 2, samplerTimers: 1 });
    await minePending;
    await mineRun;
    await expect(theirs.next()).resolves.toEqual(WAKE);
    const reused = open(pool, "project", "session");
    await reused.return!();
    const settled = Promise.allSettled([theirsRun]);
    service.close();
    await settled;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("runs one shared timer, wakes project waits without reads and samples legacy targets only when present", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { service, store, wait } = legacy(pool);
    const project = open(pool, "project", "session");
    await project.next();
    const pending = project.next();
    store.getTestRunStatus.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toEqual(WAKE);
    // No empty legacy pass and no store access for a project wakeup.
    expect(store.getTestRunStatus).not.toHaveBeenCalled();
    expect(store.getProject).not.toHaveBeenCalled();

    const runs = [wait("run", "a"), wait("run", "b")];
    const next = project.next();
    store.getTestRunStatus.mockClear();
    expect(pool.diagnostics().samplerTimers).toBe(1);
    expect(vi.getTimerCount()).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(next).resolves.toEqual(WAKE);
    // One grouped pass, one read for the shared run target.
    expect(store.getTestRunStatus).toHaveBeenCalledOnce();
    await project.return!();
    expect(pool.diagnostics()).toMatchObject({ projectWaiters: 0, legacyWaiters: 2, samplerTimers: 1 });
    const settled = Promise.allSettled(runs);
    service.close();
    await settled;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports counts only, never a project, run or session ID", async () => {
    vi.useFakeTimers();
    const pool = new StatusWaitPool();
    const { service, wait } = legacy(pool);
    const projectId = "project-7f1c-private";
    const sessionKey = "agent:mcp:private-session";
    const runId = "run-private-id";
    const project = open(pool, projectId, sessionKey);
    const run = wait(runId, sessionKey);
    const reports = [pool.diagnostics(), pool.diagnostics(sessionKey), service.diagnostics(), service.diagnostics(sessionKey)];
    for (const report of reports) {
      const text = JSON.stringify(report);
      for (const secret of [projectId, sessionKey, runId, "private"]) expect(text).not.toContain(secret);
      for (const value of Object.values(report)) expect(typeof value).toBe("number");
    }
    expect(Object.keys(pool.diagnostics()).sort()).toEqual(["legacyWaiters", "projectWaiters", "samplerTimers", "targets", "waiters"]);
    expect(Object.keys(pool.diagnostics(sessionKey)).sort()).toEqual(["legacyWaiters", "projectWaiters", "waiters"]);
    const settled = Promise.allSettled([run]);
    await project.return!();
    pool.close();
    await settled;
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Project } from "@/shared/contracts";
import type { ScopedTestRunStatus } from "@/shared/contracts/scoped-verification";
import { directAdmission } from "@/server/database-admission";
import { StatusService } from "./status-service";

const project = {
  id: "09ca1e75-1f7a-4bb5-a607-a0af3a785260", name: "Web", port: 3000,
  selectedWorktreePath: "/code/web", repositoryPath: "/private/repository",
  environment: { SECRET: "do-not-leak" },
} as unknown as Project;

function fixture(onResume = () => {}) {
  let phase: "running" | "passed" = "passed";
  const store = {
    admission: { ...directAdmission, idle: async <T>(operation: () => Promise<T>) => {
      const result = await operation();
      onResume();
      return result;
    } },
    getProject: vi.fn(() => project),
    getTestRunStatus: vi.fn(() => ({
      id: "run", projectId: project.id, presetId: "node:test", worktreePath: "/code/web",
      worktreeHead: "queued-head", worktreeBranch: "main", worktreeDirty: false,
      phase, queuePosition: null, queuedAt: "2026-09-08T00:00:00.000Z",
      startedAt: "2026-09-08T00:00:01.000Z", finishedAt: phase === "passed" ? "2026-09-08T00:00:02.000Z" : null,
      exitCode: phase === "passed" ? 0 : null, signal: null, error: null,
      source: {
        version: 1 as const, scope: "git-observations" as const,
        enqueue: { observedAt: "2026-09-08T00:00:00.000Z", head: "queued-head", branch: "main", dirty: false, statusDigest: "clean", statusEntries: 0, complete: true, errorCode: null },
        preflight: { observedAt: "2026-09-08T00:00:01.000Z", head: "execution-head", branch: "main", dirty: false, statusDigest: "clean", statusEntries: 0, complete: true, errorCode: null },
        finish: { observedAt: "2026-09-08T00:00:02.000Z", head: "execution-head", branch: "main", dirty: false, statusDigest: "clean", statusEntries: 0, complete: true, errorCode: null },
        queueComparison: "match" as const, executionComparison: "match" as const,
        attribution: "observed_match" as const, reasonCodes: [], processOutcome: "passed" as const,
      },
    })),
  };
  const processes = {
    logTail: vi.fn((_projectId: string, limit: number) => ({ lines: ["a", "b", "secret-ish detail"].slice(-limit), retainedLines: 3, truncated: limit < 3 })),
  };
  const service = new StatusService(store, processes);
  return { service, store, processes, setPhase(value: "running" | "passed") { phase = value; } };
}

afterEach(() => vi.useRealTimers());

describe("StatusService", () => {
  const safeStatus: ScopedTestRunStatus = {
    runId: "run", projectId: project.id, presetId: "node:test", worktreePath: "/code/web", phase: "queued",
    queuedAt: "2026-09-08T00:00:00.000Z", startedAt: null, finishedAt: null, exitCode: null, errorCode: null,
    source: { queuedHead: "queued-head", preflightHead: null, finishHead: null, attribution: "pending", processOutcome: null },
  };

  it.each(["change", "timeout"])("refuses a scoped %s result revoked while completion waits for re-admission", async outcome => {
    vi.useFakeTimers();
    let active = true;
    const { service } = fixture(() => { active = false; });
    const status = { ...safeStatus };
    const target = { kind: "scoped-run" as const, id: safeStatus.runId, read: () => {
      if (!active) throw new Error("revoked");
      return service.scopedTest(status, "credential-session");
    } };
    const cursor = target.read().cursor;
    const waiting = service.wait(target, cursor, "session", outcome === "change" ? 10_000 : 50);
    const denied = expect(waiting).rejects.toThrow("revoked");
    if (outcome === "change") status.phase = "running";
    await vi.advanceTimersByTimeAsync(outcome === "change" ? 1_000 : 50);
    await denied;
    expect(service.diagnostics()).toEqual({ waiters: 0, targets: 0, waiterTimers: 0, samplerTimers: 0 });
    service.close();
  });

  it("shares budgets with installation waits but never shares a scoped reader's authority or raw observation", async () => {
    vi.useFakeTimers();
    const { service, store, processes } = fixture();
    let active = true;
    const one = { kind: "scoped-run" as const, id: safeStatus.runId, read: () => {
      if (!active) throw new Error("revoked");
      return service.scopedTest(safeStatus, "one");
    } };
    const two = { kind: "scoped-run" as const, id: safeStatus.runId, read: () => service.scopedTest(safeStatus, "two") };
    const waits = [service.wait(one, one.read().cursor, "session"),
      ...Array.from({ length: 3 }, () => service.wait(two, two.read().cursor, "session"))];
    const firstDenied = expect(waits[0]).rejects.toThrow("revoked");
    active = false;
    await vi.advanceTimersByTimeAsync(1_000);
    await firstDenied;
    expect(service.diagnostics().waiters).toBe(3);
    expect(store.getProject).not.toHaveBeenCalled();
    expect(store.getTestRunStatus).not.toHaveBeenCalled();
    expect(processes.logTail).not.toHaveBeenCalled();
    const installation = service.test("run");
    const final = service.wait({ kind: "run", id: "run" }, installation.cursor, "session");
    await expect(service.wait(two, two.read().cursor, "session")).resolves.toMatchObject({ errorCode: "status_wait_busy" });
    const settled = Promise.allSettled([...waits.slice(1), final]);
    service.cancelSession("session");
    await settled;
    expect(vi.getTimerCount()).toBe(0);
    service.close();
  });

  it("leaves project status to the operations registry", () => {
    const { service } = fixture();
    expect("project" in service).toBe(false);
    expect("scopedProject" in service).toBe(false);
    service.close();
  });

  it("waits for the run to finish and tears down on change", async () => {
    vi.useFakeTimers();
    const { service, setPhase } = fixture();
    setPhase("running");
    const current = service.test("run");
    const waiting = service.wait({ kind: "run", id: "run" }, current.cursor, "session", 10_000);
    setPhase("passed");
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waiting).resolves.toMatchObject({ changed: true, result: { status: { phase: "passed" } } });
    service.close();
  });

  it("times out quietly and releases its timer", async () => {
    vi.useFakeTimers();
    const { service } = fixture();
    const current = service.test("run");
    const waiting = service.wait({ kind: "run", id: "run" }, current.cursor, "session", 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(waiting).resolves.toMatchObject({ changed: false, cursor: current.cursor });
    expect(vi.getTimerCount()).toBe(0);
    service.close();
  });

  it("cleans up already-aborted and subsequently cancelled waits", async () => {
    vi.useFakeTimers();
    const { service } = fixture();
    const current = service.test("run");
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    await expect(service.wait({ kind: "run", id: "run" }, current.cursor, "session", 10_000, alreadyAborted.signal))
      .rejects.toThrow("STATUS_WAIT_CANCELLED");
    expect(vi.getTimerCount()).toBe(0);

    const controller = new AbortController();
    const waiting = service.wait({ kind: "run", id: "run" }, current.cursor, "session", 10_000, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow("STATUS_WAIT_CANCELLED");
    expect(vi.getTimerCount()).toBe(0);
    service.close();
  });

  it("rejects outstanding waits on close and releases limits", async () => {
    vi.useFakeTimers();
    const { service } = fixture();
    const current = service.test("run");
    const waiting = service.wait({ kind: "run", id: "run" }, current.cursor, "session", 10_000);
    service.close();
    await expect(waiting).rejects.toThrow("STATUS_CLOSED");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up when the post-registration recheck fails", async () => {
    vi.useFakeTimers();
    const { service, store } = fixture();
    const current = service.test("run");
    const run = store.getTestRunStatus();
    store.getTestRunStatus
      .mockReturnValueOnce(run)
      .mockImplementationOnce(() => { throw new Error("query failed"); });
    await expect(service.wait({ kind: "run", id: "run" }, current.cursor, "session", 10_000))
      .rejects.toThrow("query failed");
    expect(vi.getTimerCount()).toBe(0);
    service.close();
  });

  it("bounds waits per session without retaining the rejected waiter", async () => {
    vi.useFakeTimers();
    const { service } = fixture();
    const current = service.test("run");
    const controllers = Array.from({ length: 4 }, () => new AbortController());
    const waits = controllers.map((controller) => service.wait(
      { kind: "run", id: "run" }, current.cursor, "session", 10_000, controller.signal,
    ));
    await expect(service.wait({ kind: "run", id: "run" }, current.cursor, "session", 10_000))
      .resolves.toMatchObject({ changed: false, errorCode: "status_wait_busy", retryAfterMs: 2_000 });
    controllers.forEach((controller) => controller.abort());
    await Promise.allSettled(waits);
    expect(vi.getTimerCount()).toBe(0);
    service.close();
  });

  it("shares one target projection per sampling tick", async () => {
    vi.useFakeTimers();
    const { service, store, processes } = fixture();
    const first = service.test("run");
    const waits = ["session-a", "session-b"].map((session) => service.wait(
      { kind: "run", id: "run" }, first.cursor, session, 10_000,
    ));
    store.getTestRunStatus.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.getTestRunStatus).toHaveBeenCalledOnce();
    expect(processes.logTail).not.toHaveBeenCalled();
    service.close();
    await Promise.allSettled(waits);
  });

  it("projects bounded execution source evidence without logs", () => {
    const { service } = fixture();
    const result = service.test("run");
    expect(result.status.source).toEqual({
      queuedHead: "queued-head", preflightHead: "execution-head", finishHead: "execution-head",
      attribution: "observed_match", queueComparison: "match", executionComparison: "match",
      processOutcome: "passed", reasonCodes: [],
    });
    expect(Buffer.byteLength(JSON.stringify(result, null, 2), "utf8")).toBeLessThan(16 * 1024);
    service.close();
  });

  it("bounds explicit runtime log tails", () => {
    const { service, processes } = fixture();
    expect(service.logs(project.id, 2)).toMatchObject({ lines: ["b", "secret-ish detail"], retainedLines: 3, truncated: true });
    expect(processes.logTail).toHaveBeenCalledWith(project.id, 2);
    service.close();
  });

  it("bounds runtime logs after JSON escaping", () => {
    const { service, processes } = fixture();
    processes.logTail.mockReturnValue({ lines: ["\u0000".repeat(4_000)], retainedLines: 1, truncated: false });
    const result = service.logs(project.id, 1);
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(16 * 1024);
    expect(result.truncated).toBe(true);
    service.close();
  });
});

it("reports owned waiter timers and the shared sampler until settlement", async () => {
  const { service } = fixture();
  const current = service.test("run");
  const abort = new AbortController();
  const waiting = service.wait({ kind: "run", id: "run" }, current.cursor, "session", 20000, abort.signal);
  expect(service.diagnostics()).toEqual({ waiters: 1, targets: 1, samplerTimers: 1, waiterTimers: 1 });
  expect(service.diagnostics("session")).toEqual({ waiters: 1, waiterTimers: 1 });
  expect(service.diagnostics("another-session")).toEqual({ waiters: 0, waiterTimers: 0 });
  abort.abort();
  await expect(waiting).rejects.toThrow("STATUS_WAIT_CANCELLED");
  expect(service.diagnostics()).toEqual({ waiters: 0, targets: 0, samplerTimers: 0, waiterTimers: 0 });
  expect(service.diagnostics("session")).toEqual({ waiters: 0, waiterTimers: 0 });
  service.close();
});

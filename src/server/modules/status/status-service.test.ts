import { expect, it, describe, vi } from "vitest";

import type { Project } from "@/shared/contracts";
import { StatusService } from "./status-service";
import { StatusWaitPool } from "./status-wait-pool";

const project = {
  id: "09ca1e75-1f7a-4bb5-a607-a0af3a785260", name: "Web", port: 3000,
  selectedWorktreePath: "/code/web", repositoryPath: "/private/repository",
  environment: { SECRET: "do-not-leak" },
} as unknown as Project;

function fixture(pool?: StatusWaitPool) {
  const store = { getProject: vi.fn((id: string) => id === project.id ? project : null) };
  const processes = {
    logTail: vi.fn((_projectId: string, limit: number) => ({ lines: ["a", "b", "secret-ish detail"].slice(-limit), retainedLines: 3, truncated: limit < 3 })),
  };
  return { service: new StatusService(store, processes, pool), processes };
}

describe("StatusService", () => {
  it("leaves project and test-run status, and the waits on them, to the operations registry", () => {
    const { service } = fixture();
    for (const name of ["project", "scopedProject", "test", "scopedTest", "wait", "cancelSession"]) expect(name in service, name).toBe(false);
    service.close();
  });

  it("bounds explicit runtime log tails and refuses an unknown project", () => {
    const { service, processes } = fixture();
    expect(service.logs(project.id, 2)).toMatchObject({ lines: ["b", "secret-ish detail"], retainedLines: 3, truncated: true });
    expect(processes.logTail).toHaveBeenCalledWith(project.id, 2);
    expect(() => service.logs("unknown")).toThrow("STATUS_NOT_FOUND");
    expect(processes.logTail).toHaveBeenCalledOnce();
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

  it("owns the one shared pool: reports its counts and closes it", () => {
    const pool = new StatusWaitPool();
    const { service } = fixture(pool);
    expect(service.waitPool).toBe(pool);
    expect(fixture().service.waitPool).toBeInstanceOf(StatusWaitPool);
    const wait = pool.openProject("project", "session");
    expect(typeof wait).toBe("object");
    expect(service.diagnostics()).toEqual({ waiters: 1, waiterTimers: 0, targets: 1, samplerTimers: 0 });
    service.close();
    expect(pool.closed).toBe(true);
    expect(service.diagnostics()).toEqual({ waiters: 0, waiterTimers: 0, targets: 0, samplerTimers: 0 });
  });
});

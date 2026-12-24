import { expect, it, describe } from "vitest";

import { StatusService } from "./status-service";
import { StatusWaitPool } from "./status-wait-pool";

describe("StatusService", () => {
  it("leaves status, waits and logs to the operations registry", () => {
    const service = new StatusService();
    for (const name of ["project", "scopedProject", "test", "scopedTest", "wait", "cancelSession", "logs"]) expect(name in service, name).toBe(false);
    service.close();
  });

  it("owns the one shared pool: reports its counts and closes it", () => {
    const pool = new StatusWaitPool();
    const service = new StatusService(pool);
    expect(service.waitPool).toBe(pool);
    expect(new StatusService().waitPool).toBeInstanceOf(StatusWaitPool);
    const wait = pool.openProject("project", "session");
    expect(typeof wait).toBe("object");
    expect(service.diagnostics()).toEqual({ waiters: 1, waiterTimers: 0, targets: 1, samplerTimers: 0 });
    service.close();
    expect(pool.closed).toBe(true);
    expect(service.diagnostics()).toEqual({ waiters: 0, waiterTimers: 0, targets: 0, samplerTimers: 0 });
  });
});

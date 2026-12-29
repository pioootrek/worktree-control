import { describe, expect, it } from "vitest";
import { SecurityFenceError } from "../infrastructure/sqlite/security-fence";
import { ProviderAdminError } from "../modules/authentication";
import { createControllerShutdown, shutdownFailureReport } from "./controller-shutdown";

const PREFIX = "Controller shutdown did not complete cleanly.";
const RETAINED = "The process keeps running and keeps the ownership it has not released.";
const SECRET = "private-sentinel /private/state/state.sqlite3 SELECT token FROM private";
const coded = (code: string, cause?: unknown) => Object.assign(new Error(SECRET, { cause }), { code });
const fence = () => new SecurityFenceError("security_fence_pending", undefined, { phase: "announce", reason: "publication", commit: "not_committed" }, coded("EIO"));

type Step = "schedules" | "backups" | "remote" | "mcp" | "controller" | "admin" | "provider" | "service" | "access" | "lock";
/** The production shutdown over recording owners; a step with a failure throws it. */
function owners(failures: Partial<Record<Step, unknown>>) {
  const steps: Step[] = [];
  const run = (step: Step) => { steps.push(step); if (step in failures) throw failures[step]; };
  const closer = (step: Step) => ({ async close() { run(step); } });
  const shutdown = createControllerShutdown({
    service: { closeAdmission() {}, async shutdown() { run("service"); } }, stopping() {},
    userSchedules: closer("schedules"), backups: closer("backups"), remoteVerification: closer("remote"), mcp: closer("mcp"),
    controller: closer("controller"), adminSocket: closer("admin"), authenticationProvider: { async dispose() { run("provider"); } },
    removeServiceAccess() { run("access"); }, controllerLock: { held: () => true, release() { run("lock"); } },
  });
  return { steps, shutdown };
}
const failure = async (shutdown: () => Promise<void>): Promise<unknown> => shutdown().then(() => { throw new Error("The shutdown succeeded."); }, (error: unknown) => error);

describe("the report of a failed shutdown", () => {
  it("names the fence and the first fault behind it when the service cannot close, and releases nothing", async () => {
    // As `ControlService.shutdown` collects what its test queue throws.
    const { steps, shutdown } = owners({ service: new AggregateError([fence()], SECRET) });
    const error = await failure(shutdown);
    expect(shutdownFailureReport(error)).toBe(`${PREFIX} Known cause codes: security_fence_pending, EIO. ${RETAINED}`);
    expect(steps).toEqual(["schedules", "backups", "remote", "mcp", "controller", "admin", "provider", "service"]);
    // A later call answers the same failure and repeats no step.
    expect(await failure(shutdown)).toBe(error);
    expect(steps).not.toContain("lock"); expect(steps).toHaveLength(8);
  });

  it("names an unconfirmed provider disposal, and releases neither the service nor the lock", async () => {
    // What `dispose` of the provider lifetime throws.
    const { steps, shutdown } = owners({ provider: new ProviderAdminError("disposal_unconfirmed", undefined, false) });
    expect(shutdownFailureReport(await failure(shutdown))).toBe(`${PREFIX} Known cause codes: disposal_unconfirmed. ${RETAINED}`);
    expect(steps).toEqual(["schedules", "backups", "remote", "mcp", "controller", "admin", "provider"]);
  });

  it("names the failures of several listeners and leaves the database open", async () => {
    const { steps, shutdown } = owners({ backups: coded("ENOSPC"), mcp: coded("EPIPE"), admin: new Error(SECRET) });
    expect(shutdownFailureReport(await failure(shutdown))).toBe(`${PREFIX} Known cause codes: ENOSPC, EPIPE. ${RETAINED}`);
    expect(steps).toEqual(["schedules", "backups", "remote", "mcp", "controller", "admin"]);
  });

  it("claims no more than the ownership still held when only the last step fails", async () => {
    const { steps, shutdown } = owners({ access: coded("EACCES") });
    expect(shutdownFailureReport(await failure(shutdown))).toBe(`${PREFIX} Known cause codes: EACCES. ${RETAINED}`);
    expect(steps.at(-1)).toBe("access");
  });

  it.each([
    ["an error without a code", new Error(SECRET)], ["an unlisted code", coded("PRIVATE_SENTINEL")], ["a code with more text", coded(`EIO ${SECRET}`)],
    ["a thrown string", SECRET], ["nothing", undefined],
    ["an error whose fields throw", Object.defineProperties(new Error(SECRET), { code: { get() { throw new Error(SECRET); } }, message: { get() { throw new Error(SECRET); } } })],
  ])("repeats nothing of %s", async (_, thrown) => {
    expect(shutdownFailureReport(await failure(owners({ service: thrown }).shutdown))).toBe(`${PREFIX} No known cause code. ${RETAINED}`);
  });

  it("stays one short line whatever the failures are", () => {
    const codes = ["SQLITE_IOERR_CHECKRESERVEDLOCK", "SQLITE_CONSTRAINT_FOREIGNKEY", "SQLITE_CONSTRAINT_COMMITHOOK", "SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_IOERR_ROLLBACK_ATOMIC",
      "SQLITE_ERROR_MISSING_COLLSEQ", "SQLITE_CANTOPEN_NOTEMPDIR", "security_fence_establishment_required", "EIO"];
    const report = shutdownFailureReport(new AggregateError(codes.map(code => coded(code))));
    expect(report).not.toContain("EIO."); expect(report).not.toContain("\n"); expect(report.length).toBeLessThan(512);
  });
});

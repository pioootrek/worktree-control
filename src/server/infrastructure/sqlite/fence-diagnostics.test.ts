import { describe, expect, it } from "vitest";
import { providerAdminErrorBody } from "../../modules/authentication";
import { fenceFault, maintenanceCategory, type MaintenanceCategory, type MaintenanceStage } from "./fence-diagnostics";
import { maintenanceFailure, SecurityFenceError, SecurityFenceSpaceError } from "./security-fence";

const SECRET = "/fixture/secret";
const coded = (code: unknown, cause?: unknown) => Object.assign(new Error(SECRET), { code }, cause === undefined ? {} : { cause });
const NOTHING = { code: null, phase: null, reason: null, commit: null, causeCode: null };

describe("the description of a latched fence", () => {
  it("repeats the closed values of a refusal and the allowlisted code nearest in its causes", () => {
    const refusal = new SecurityFenceError("security_fence_pending", undefined, { phase: "commit", reason: "commit_unknown", commit: "unknown" });
    expect(fenceFault(refusal, coded("SQLITE_FULL"))).toEqual({ code: "security_fence_pending", phase: "commit", reason: "commit_unknown", commit: "unknown", causeCode: "SQLITE_FULL" });
    expect(fenceFault(refusal, coded(undefined, coded("EIO", coded("ENOSPC"))))).toMatchObject({ causeCode: "EIO" });
    // A refusal without a diagnostic, one without a cause, and no refusal at all.
    expect(fenceFault(new SecurityFenceError("security_fence_recovery_required"), undefined)).toEqual({ ...NOTHING, code: "security_fence_recovery_required" });
    expect(fenceFault(null, undefined)).toEqual(NOTHING);
  });

  it("gives null for every value outside its lists, runs no accessor and never throws", () => {
    const accessor = (key: string) => Object.defineProperty({}, key, { enumerable: true, get() { throw new Error(SECRET); } });
    const cycle = coded(undefined); Object.assign(cycle, { cause: cycle });
    const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error(SECRET); }, getPrototypeOf() { throw new Error(SECRET); }, get() { throw new Error(SECRET); } });
    for (const [name, refusal, cause] of [
      ["forged strings", { code: SECRET, diagnostic: { phase: SECRET, reason: SECRET, commit: SECRET } }, coded(SECRET)],
      ["names of Object.prototype", { code: "constructor", diagnostic: { phase: "toString", reason: "__proto__", commit: "hasOwnProperty" } }, coded("constructor")],
      ["other types", { code: ["security_fence_pending"], diagnostic: { phase: { toString: () => "commit" }, reason: 1, commit: true } }, coded(["EIO"])],
      ["codes that only look right", { code: "security_fence_secret", diagnostic: "commit" }, coded("ESECRET")],
      ["inherited values", Object.create({ code: "security_fence_pending", diagnostic: { phase: "commit" } }), Object.create({ code: "EIO" })],
      ["accessors", accessor("code"), accessor("code")], ["an accessor diagnostic", accessor("diagnostic"), accessor("cause")],
      ["proxies", proxy, proxy], ["a proxy diagnostic", { diagnostic: proxy }, coded(undefined, proxy)], ["a cycle", {}, cycle], ["no object", "security_fence_pending", "EIO"],
    ] as const) expect(fenceFault(refusal, cause), name).toEqual(NOTHING);
  });
});

describe("the category of a failed maintenance", () => {
  it("names the stage, lets no space outrank it, and a host fault only where the stage would read as a verdict about the database", () => {
    const stages: MaintenanceStage[] = ["publication", "transaction", "validation", "handoff", "unknown"];
    for (const stage of stages) {
      for (const cause of [undefined, new Error("SQLITE_FULL: ENOSPC EIO"), coded("SQLITE_CONSTRAINT_CHECK"), coded(SECRET)]) expect(maintenanceCategory(stage, cause), stage).toBe(stage);
      for (const code of ["ENOSPC", "EDQUOT", "SQLITE_FULL", "SQLITE_IOERR_SHMSIZE"]) expect(maintenanceCategory(stage, coded(undefined, coded(code))), `${stage} ${code}`).toBe("capacity");
      for (const code of ["EIO", "EROFS", "SQLITE_IOERR_WRITE", "SQLITE_CANTOPEN"]) {
        expect(maintenanceCategory(stage, coded(code)), `${stage} ${code}`).toBe(stage === "publication" || stage === "handoff" ? stage : "io");
      }
    }
  });

  it("keeps a fence refusal as the same object when the commit is proved, and never claims a commit that is not", () => {
    const cause = coded("ENOSPC"), diagnostic = { phase: "confirm", reason: "publication", commit: "committed" } as const;
    const space = new SecurityFenceSpaceError(undefined, diagnostic, cause), message = space.message;
    expect(maintenanceFailure(space, "publication", "committed")).toBe(space);
    expect(space).toBeInstanceOf(SecurityFenceSpaceError);
    expect(space).toMatchObject({ committed: true, waitsForSpace: true, message, diagnostic, maintenanceCategory: "capacity", maintenanceCommit: "committed" });
    expect((space as { cause?: unknown }).cause).toBe(cause);
    expect(Object.keys(space)).not.toContain("cause");

    for (const commit of ["none", "not_committed", "unknown"] as const) {
      const failure = maintenanceFailure(cause, "transaction", commit);
      expect(failure).toMatchObject({ code: "security_fence_pending", committed: false, maintenanceCategory: "capacity", maintenanceCommit: commit });
      expect((failure as { cause?: unknown }).cause).toBe(cause);
      // A commit that a refusal already carries is not taken back.
      expect(maintenanceFailure(new SecurityFenceError("security_fence_pending", true), "validation", commit)).toMatchObject({ committed: true, maintenanceCommit: "committed" });
    }
    // Before the run's own pending witness there is no stage, so no category.
    expect(providerAdminErrorBody(maintenanceFailure(cause, undefined, "none"))).toEqual({ code: "security_fence_pending", error: expect.any(String) });
  });

  it("shows the operator each category and nothing else of the failure", () => {
    const shown: MaintenanceCategory[] = [];
    for (const stage of ["publication", "transaction", "validation", "handoff", "unknown"] as const) {
      for (const code of [undefined, "EIO", "ENOSPC"]) {
        const failure = maintenanceFailure(coded(code), stage, "committed"), body = providerAdminErrorBody(failure);
        expect(body).toEqual({ code: "security_fence_pending", error: expect.any(String), committed: true, maintenanceCategory: failure.maintenanceCategory });
        expect(`${JSON.stringify(body)}${JSON.stringify(failure)}`).not.toContain(SECRET);
        shown.push(failure.maintenanceCategory!);
      }
    }
    expect([...new Set(shown)].sort()).toEqual(["capacity", "handoff", "io", "publication", "transaction", "unknown", "validation"]);
  });
});

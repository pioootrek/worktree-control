import { describe, expect, it, vi } from "vitest";
import {
  afterCleanup, atBackupStage, backupFailureCode, backupStage, isMaintenanceBackupCategory, MAINTENANCE_BACKUP_CATEGORIES, maintenanceBackupCategory, withCleanup, type MaintenanceBackupStage,
} from "./maintenance-backup-failure";

const coded = (code: string, cause?: unknown) => Object.assign(new Error("fixture /home/operator/secret", cause === undefined ? undefined : { cause }), { code });
const thrown = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } throw new Error("expected a failure"); };

describe("maintenance backup categories", () => {
  it.each<[string, MaintenanceBackupStage | null, string]>([
    // Space and other host faults decide at any stage.
    ["ENOSPC", null, "capacity"], ["EDQUOT", "destination", "capacity"], ["SQLITE_FULL", "validation", "capacity"], ["SQLITE_IOERR_SHMSIZE", null, "capacity"],
    ["EIO", null, "io"], ["EIO", "destination", "io"], ["EMFILE", "validation", "io"], ["SQLITE_IOERR_WRITE", "validation", "io"], ["SQLITE_BUSY", null, "io"], ["SQLITE_CANTOPEN", "validation", "io"],
    // A refused access is the destination's fault only at that stage.
    ["EACCES", "destination", "destination"], ["EROFS", "destination", "destination"], ["EACCES", "validation", "io"], ["EPERM", null, "io"],
    // What a path is, or is not, means nothing without its stage.
    ["ENOTDIR", "destination", "destination"], ["EEXIST", "destination", "destination"], ["ENOENT", "validation", "validation"], ["ENOENT", null, "unknown"],
    ["SQLITE_CORRUPT", null, "validation"], ["SQLITE_NOTADB", "validation", "validation"], ["SQLITE_ERROR", null, "unknown"],
    // An arbitrary code is no evidence, however it looks.
    ["ENOSPC ", null, "unknown"], ["enospc", null, "unknown"], ["EWHATEVER", null, "unknown"], ["SQLITE_IOERR_FORGED", null, "unknown"], ["capacity", null, "unknown"],
  ])("%s at stage %s is %s", (code, stage, category) => {
    const error = coded(code);
    if (stage) expect(atBackupStage(stage, error)).toBe(error);
    expect(maintenanceBackupCategory(error)).toBe(category);
    // The same evidence one or more causes below.
    expect(maintenanceBackupCategory(new Error("outer", { cause: new Error("middle", { cause: error }) }))).toBe(category);
  });

  it("gives an error without a code its recorded stage, the innermost one, and changes nothing about it", () => {
    const error = Object.freeze(new Error("fixture"));
    expect(maintenanceBackupCategory(error)).toBe("unknown");
    expect(thrown(() => backupStage("validation", () => backupStage("destination", () => { throw error; })))).toBe(error);
    expect(maintenanceBackupCategory(error)).toBe("destination");
    expect(Reflect.ownKeys(error).sort()).toEqual(["message", "stack"]);
    // A failure the stage says is not its own keeps no stage.
    const other = new Error("fixture");
    expect(thrown(() => backupStage("validation", () => { throw other; }, () => false))).toBe(other);
    expect(maintenanceBackupCategory(other)).toBe("unknown");
    expect(backupStage("validation", () => 7)).toBe(7);
  });

  it("keeps the failure when it cannot be examined for its stage", () => {
    const hostile = Object.defineProperty(new Error("first"), "code", { get() { throw new Error("getter"); } });
    const examine = (error: unknown) => (error as { code?: unknown }).code === "ENOENT";
    expect(thrown(() => backupStage("validation", () => { throw hostile; }, examine))).toBe(hostile);
    expect(maintenanceBackupCategory(hostile)).toBe("unknown");
    // The code is an own data property or nothing.
    const getter = vi.fn(() => "ENOENT"), proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); } });
    expect(backupFailureCode(coded("ENOENT"))).toBe("ENOENT");
    for (const value of [hostile, Object.defineProperty(new Error("x"), "code", { get: getter }), Object.create({ code: "ENOENT" }), proxy, "ENOENT", null, undefined]) {
      expect(backupFailureCode(value)).toBeUndefined();
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("reads no message, name, class, getter or inherited value, and survives hostile objects", () => {
    const getter = vi.fn(() => "ENOSPC");
    class CapacityError extends Error {}
    const named = new CapacityError("ENOSPC: no space left on device, SQLITE_FULL"); named.name = "ENOSPC";
    const proxy = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("trap"); }, get() { throw new Error("trap"); } });
    const values: unknown[] = [named, Object.defineProperty(new Error("x"), "code", { get: getter }), Object.defineProperty(new Error("x"), "cause", { get: getter }),
      Object.create({ code: "ENOSPC" }), { code: { toString: getter } }, { code: ["ENOSPC"] }, { stage: "destination", category: "destination", backupCategory: "io" },
      proxy, "ENOSPC", undefined, null, 28, () => undefined];
    for (const value of values) expect(maintenanceBackupCategory(value)).toBe("unknown");
    expect(getter).not.toHaveBeenCalled();
    // A thrown primitive passes through a stage unchanged and stays unknown.
    expect(thrown(() => backupStage("destination", () => { throw "ENOSPC"; }))).toBe("ENOSPC");
  });

  it("follows a bounded chain of causes and ends a cycle", () => {
    const chain = (length: number) => { let error = coded("ENOSPC"); for (let index = 0; index < length; index++) error = coded("NONE", error); return error; };
    expect(maintenanceBackupCategory(chain(7))).toBe("capacity");
    expect(maintenanceBackupCategory(chain(8))).toBe("unknown");
    const first = new Error("first"), second = new Error("second", { cause: first });
    Object.defineProperty(first, "cause", { value: second });
    expect(maintenanceBackupCategory(first)).toBe("unknown");
  });

  it("keeps the first failure when the cleanup fails too, and lets only the first decide", () => {
    const error = atBackupStage("validation", new Error("first /home/operator/secret")), cleanup = coded("ENOSPC");
    expect(afterCleanup(error, () => undefined)).toBe(error);
    const both = afterCleanup(error, () => { throw cleanup; });
    expect(both).toBeInstanceOf(AggregateError);
    expect(both).toMatchObject({ cause: error, errors: [error, cleanup], message: "The backup failed, and its cleanup failed too." });
    // Neither text is copied: not into the message, nor through the stack, which repeats it.
    expect(`${(both as Error).message} ${(both as Error).stack}`).not.toContain("/home/operator/secret");
    expect(maintenanceBackupCategory(both)).toBe("validation");
    // Around a value: the cleanup always runs, and its own failure shows only when nothing failed before.
    const ran = vi.fn();
    expect(withCleanup(() => 7, ran)).toBe(7);
    expect(thrown(() => withCleanup(() => { throw error; }, ran))).toBe(error);
    expect(ran).toHaveBeenCalledTimes(2);
    expect(thrown(() => withCleanup(() => 7, () => { throw cleanup; }))).toBe(cleanup);
    expect(thrown(() => withCleanup(() => { throw error; }, () => { throw cleanup; }))).toMatchObject({ cause: error });
  });

  it("closes the list for outputs", () => {
    expect(MAINTENANCE_BACKUP_CATEGORIES).toEqual(["destination", "capacity", "io", "validation", "unknown"]);
    for (const category of MAINTENANCE_BACKUP_CATEGORIES) expect(isMaintenanceBackupCategory(category)).toBe(true);
    for (const value of ["", "IO", "toString", undefined, null, 0, ["io"], { toString: () => "io" }]) expect(isMaintenanceBackupCategory(value)).toBe(false);
  });
});

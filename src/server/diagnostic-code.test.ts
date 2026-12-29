import { lstatSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { diagnosticCode, diagnosticCodes } from "./diagnostic-code";
import type { SecurityFenceCode } from "./infrastructure/sqlite/security-fence";

const coded = (code: unknown, cause?: unknown) => Object.assign(new Error("private message at /private/state", { cause }), { code });
const plain = (cause?: unknown) => new Error("private message", { cause });
const thrown = (run: () => unknown): unknown => { try { run(); } catch (error) { return error; } throw new Error("Nothing was thrown."); };
/** `levels` errors without a code above `error`. */
const under = (levels: number, error: unknown) => Array.from({ length: levels }).reduce<unknown>(cause => plain(cause), error);

describe("the known code of a failure", () => {
  it("reads the errors Node and the SQLite driver throw", () => {
    expect(diagnosticCode(thrown(() => lstatSync(join(import.meta.dirname, "absent-diagnostic-fixture"))))).toBe("ENOENT");
    const database = new Database(":memory:");
    try { expect(diagnosticCode(thrown(() => database.exec("no statement")))).toBe("SQLITE_ERROR"); } finally { database.close(); }
  });

  it.each(["EIO", "ENOSPC", "EDQUOT", "EROFS", "SQLITE_FULL", "SQLITE_IOERR", "SQLITE_IOERR_FSYNC", "SQLITE_CANTOPEN"])("knows %s", code => {
    expect(diagnosticCode(coded(code))).toBe(code);
    expect(diagnosticCode(plain(coded(code)))).toBe(code);
  });

  it("knows every code of the security fence", () => {
    // A new fence code fails the typecheck here until it is listed.
    const fence: Record<SecurityFenceCode, true> = {
      security_fence_owner_running: true, security_fence_establishment_required: true, security_fence_recovery_required: true, security_fence_pending: true,
      security_fence_preflight_changed: true, security_fence_backup_failed: true, security_fence_rehearsal_failed: true, security_fence_operator_collision: true,
    };
    for (const code of Object.keys(fence)) expect(diagnosticCode(coded(code)), code).toBe(code);
  });

  it.each([
    ["an unlisted code of a listed shape", "SQLITE_PRIVATE"], ["an unlisted system code", "ESECRET"], ["a listed code with more text", "EIO /private"],
    ["a listed code in lower case", "eio"], ["a fence-like code", "security_fence_private"], ["a name of Object.prototype", "constructor"], ["an empty code", ""],
    ["a number", 5], ["a list", ["EIO"]], ["a String object", Object("EIO")], ["an object with toString", { toString: () => "EIO" }],
  ])("does not report %s, and still reads the cause", (_, code) => {
    expect(diagnosticCode(coded(code))).toBeNull();
    expect(diagnosticCode(coded(code, coded("EIO")))).toBe("EIO");
  });

  it.each([["undefined", undefined], ["null", null], ["a string", "EIO"], ["a number", 5], ["a function", Object.assign(() => undefined, { code: "EIO" })], ["an error without a code", plain()]])(
    "answers null for %s", (_, error) => { expect(diagnosticCode(error)).toBeNull(); });

  it("never runs an accessor or a proxy, and reads no inherited code", () => {
    let ran = 0;
    const accessor = (key: string) => Object.defineProperty(new Error("private"), key, { get() { ran++; throw new Error("private"); } });
    const handler: ProxyHandler<object> = { get() { ran++; throw new Error("private"); }, getOwnPropertyDescriptor() { ran++; throw new Error("private"); }, ownKeys() { ran++; throw new Error("private"); } };
    const revoked = Proxy.revocable({}, {}); revoked.revoke();
    const list = [plain(), coded("ENOSPC")]; Object.defineProperty(list, 0, { get() { ran++; throw new Error("private"); } });
    for (const error of [accessor("code"), accessor("cause"), accessor("errors"), new Proxy(coded("EIO"), handler), revoked.proxy,
      plain(new Proxy(coded("EIO"), handler)), Object.assign(plain(), { errors: new Proxy([coded("EIO")], handler) }), Object.create(coded("EIO"))]) {
      expect(diagnosticCodes(error)).toEqual([]);
    }
    expect(diagnosticCodes(Object.assign(plain(), { errors: list }))).toEqual(["ENOSPC"]);
    expect(ran).toBe(0);
  });
});

describe("the known codes of nested failures", () => {
  it("names each once, the nearest first", () => {
    const error = new AggregateError([
      new AggregateError([coded("security_fence_pending", coded("EIO"))]), coded("SQLITE_FULL", coded("ENOSPC")), coded("SQLITE_FULL"), plain(),
    ]);
    expect(diagnosticCodes(error)).toEqual(["SQLITE_FULL", "security_fence_pending", "ENOSPC", "EIO"]);
    expect(diagnosticCode(error)).toBe("SQLITE_FULL");
  });

  it("ends in a cycle", () => {
    const first = plain(), second = new AggregateError([first, coded("EIO")]);
    first.cause = second; second.errors.push(second);
    expect(diagnosticCodes(first)).toEqual(["EIO"]);
  });

  it("reads eight levels and no more", () => {
    expect(diagnosticCode(under(7, coded("EIO")))).toBe("EIO");
    expect(diagnosticCode(under(8, coded("EIO")))).toBeNull();
  });

  it("reads 32 members of an aggregate and no more", () => {
    const last = (count: number) => new AggregateError([...Array.from({ length: count - 1 }, () => plain()), coded("EIO")]);
    expect(diagnosticCode(last(32))).toBe("EIO");
    expect(diagnosticCode(last(33))).toBeNull();
    expect(diagnosticCode(Object.assign(plain(), { errors: new Array(2 ** 32 - 1) }))).toBeNull();
  });

  it("examines 128 errors in all, and a wide branch hides no failure beside it", () => {
    const wide = () => new AggregateError(Array.from({ length: 32 }, () => plain()));
    // The root, its five members and the first 122 of the leaves.
    const root = (member: number, leaf: number) => {
      const branches = Array.from({ length: 5 }, wide); branches[member]!.errors[leaf] = coded("EIO"); return new AggregateError(branches);
    };
    expect(diagnosticCode(root(3, 25))).toBe("EIO");
    expect(diagnosticCode(root(3, 26))).toBeNull();
    expect(diagnosticCode(new AggregateError([wide(), wide(), wide(), wide(), wide(), coded("ENOSPC")]))).toBe("ENOSPC");
  });

  it("names eight codes and no more", () => {
    const listed = ["EACCES", "EBUSY", "EEXIST", "EIO", "ELOOP", "ENOENT", "ENOSPC", "EPERM", "EROFS"];
    expect(diagnosticCodes(new AggregateError(listed.map(code => coded(code))))).toEqual(listed.slice(0, 8));
  });
});

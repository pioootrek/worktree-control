import { describe, expect, it } from "vitest";
import { backupCheckUnfinished } from "./backup-validation";

const failure = (code?: unknown) => Object.assign(new Error("failed"), code === undefined ? {} : { code });

describe("a check of a copy that failed", () => {
  it.each([
    "ENOSPC", "EDQUOT", "EFBIG", "ENOMEM", "EMFILE", "ENFILE", "EIO", "EROFS", "EACCES", "EPERM",
    "ESTALE", "ENOTCONN", "ETIMEDOUT", "EBUSY", "EINTR", "EAGAIN", "ENODEV", "ENXIO", "EHOSTDOWN",
    "SQLITE_FULL", "SQLITE_IOERR", "SQLITE_IOERR_READ", "SQLITE_NOMEM", "SQLITE_CANTOPEN", "SQLITE_BUSY", "SQLITE_LOCKED", "SQLITE_READONLY",
  ])("says nothing about the copy after %s", code => expect(backupCheckUnfinished(failure(code))).toBe(true));
  it.each(["ENOENT", "ENOTDIR", "ELOOP", "EISDIR", "SQLITE_CORRUPT", "SQLITE_NOTADB", "SQLITE_ERROR", "ERR_ENCODING_INVALID_ENCODED_DATA", 5, undefined])(
    "is the fault of the copy after %s", code => expect(backupCheckUnfinished(failure(code))).toBe(false));
  it("takes anything else for the fault of the copy", () => { for (const value of [null, undefined, "ENOSPC", {}]) expect(backupCheckUnfinished(value)).toBe(false); });
});

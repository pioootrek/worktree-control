import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireControllerLock, ControllerAlreadyRunningError } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { runAuthCommand } from "./auth-management";
import { acquireCommandLock } from "./command-lock";
import { runAccountCommand, runOnlineRead, runRoleCommand, SessionDescribeError } from "./session-describe";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const act of cleanup.splice(0).reverse()) await act();
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "cli-command-lock-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  for (const directory of [paths.dataDirectory, paths.stateDirectory, dirname(paths.adminSocketPath)]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  return paths;
}
type Paths = ReturnType<typeof fixture>;
/** A controller's private socket, which answers every request alike. */
async function listen(paths: Paths, status = 200, body: unknown = {}): Promise<{ server: Server; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!); request.resume();
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }); response.end(JSON.stringify(body));
  });
  await new Promise<void>(resolve => server.listen(paths.adminSocketPath, resolve));
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { server, requests };
}
/** The record of a lock another live process holds. */
const heldElsewhere = (paths: Paths) => writeFileSync(paths.controllerLockPath,
  `${JSON.stringify({ pid: process.ppid, token: "another-owner", startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
/** From now on no lock record can be written, or only not the database's own, so that the store cannot open under the controller lock. */
function fillDisk(from: "command" | "store" = "command") {
  const open = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
    if (String(path).endsWith(".new") && (from === "command" || String(path).includes(".owner.lock."))) throw Object.assign(new Error(`ENOSPC: no space left on device, open '${String(path)}'`), { code: "ENOSPC" });
    return open(path, ...rest);
  });
}
const failure = async (work: Promise<unknown>) => { try { await work; } catch (error) { return error; } throw new Error("The command was not refused."); };
const refusal = async (work: Promise<unknown>) => { const error = await failure(work); expect(error).toBeInstanceOf(SessionDescribeError); return (error as SessionDescribeError).error; };
const read = (paths: Paths) => runOnlineRead({ path: "/api/operations/capacity.read", input: {}, success: () => true }, paths, () => {});
const FULL = { category: "unavailable", status: 503, reason: "database_unavailable", retry: "retry" };

describe("the controller lock of a command", () => {
  it("is the ordinary lock when nothing is in the way, without looking for a controller", async () => {
    const paths = fixture(), lock = await acquireCommandLock(paths);
    expect(lock.held()).toBe(true);
    lock.release();
  });

  it("finds the running controller although the disk has no room for the command's own record", async () => {
    const paths = fixture();
    heldElsewhere(paths); await listen(paths); fillDisk();
    expect(await failure(acquireCommandLock(paths))).toMatchObject({ name: "ControllerAlreadyRunningError", pid: process.ppid });
  });

  it("finds the running controller although another command tries the lock at the same moment", async () => {
    const paths = fixture();
    heldElsewhere(paths); await listen(paths); mkdirSync(`${paths.controllerLockPath}.acquiring`);
    expect(await failure(acquireCommandLock(paths))).toBeInstanceOf(ControllerAlreadyRunningError);
  });

  it("waits for another command that tries the lock or has it, and then gets it", async () => {
    const paths = fixture(), guard = `${paths.controllerLockPath}.acquiring`;
    mkdirSync(guard); setTimeout(() => rmdirSync(guard), 60);
    (await acquireCommandLock(paths)).release();
    heldElsewhere(paths); setTimeout(() => rmSync(paths.controllerLockPath), 60);
    (await acquireCommandLock(paths)).release();
  });

  it("waits only so long, and then keeps the refusal and what caused it", async () => {
    const paths = fixture(), guard = `${paths.controllerLockPath}.acquiring`;
    mkdirSync(guard);
    expect(await failure(acquireCommandLock(paths, 60))).toMatchObject({ message: expect.stringContaining("Ownership acquisition is in progress") });
    expect(fs.existsSync(guard)).toBe(true);
    rmdirSync(guard); heldElsewhere(paths);
    expect(await failure(acquireCommandLock(paths, 60))).toMatchObject({ pid: process.ppid });
    expect(fs.existsSync(paths.controllerLockPath)).toBe(true);
  });

  it("refuses at once what waiting cannot change: an unrecognized lock, also beside a controller, and a full disk without one", async () => {
    const paths = fixture();
    const { requests } = await listen(paths);
    writeFileSync(paths.controllerLockPath, "malformed", { mode: 0o600 });
    expect(await failure(acquireCommandLock(paths, 60_000))).toMatchObject({ message: expect.stringContaining("incomplete or unrecognized") });
    expect(requests).toEqual([]);
    const stopped = fixture(); fillDisk();
    expect(await failure(acquireCommandLock(stopped, 60_000))).toMatchObject({ code: "ENOSPC" });
  });
});

describe("a command while the disk is full", () => {
  it("passes on the running controller's own reason", async () => {
    const paths = fixture(), error = { ...FULL, effect: null };
    heldElsewhere(paths);
    const { requests } = await listen(paths, 503, { error }); fillDisk();
    expect(await refusal(read(paths))).toEqual(error);
    expect(requests).toEqual(["/api/operations/capacity.read"]);
  });

  it("gives the same reason without a controller, for a read and for a write that did not begin", async () => {
    const paths = fixture(); fillDisk();
    expect(await refusal(read(paths))).toEqual({ ...FULL, effect: null });
    expect(await refusal(runRoleCommand("admin-role", ["grant", "acc-1", "--expected-revision", "0", "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
      { write() {}, reportError() {} }))).toEqual({ ...FULL, effect: "not_started" });
  });

  it("`auth fence inspect` and `auth provider status` name the disk, not the authentication provider, and no path", async () => {
    const paths = fixture(); fillDisk();
    for (const args of [["fence", "inspect"], ["provider", "status"]]) {
      const error = await failure(runAuthCommand(args, paths, { write() {} })) as Error & { code: string };
      expect(error.code, args.join(" ")).toBe("database_unavailable");
      expect(error.message, args.join(" ")).toContain("The disk that holds the controller's data is full");
      expect(error.message, args.join(" ")).not.toContain(paths.stateDirectory);
    }
  });

  it("says that a write did not begin when only the store found no room", async () => {
    const paths = fixture(), directories = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], output = { write() {}, reportError() {} };
    fillDisk("store");
    expect(await refusal(runRoleCommand("admin-role", ["grant", "acc-1", "--expected-revision", "0", ...directories], output))).toEqual({ ...FULL, effect: "not_started" });
    const input = new PassThrough();
    input.end(JSON.stringify({ email: "owner@example.test", name: "Owner", password: "a long enough password" }));
    expect(await refusal(runAccountCommand(["enroll", "acc-1", "--input-stdin", ...directories], output, 2_000, { input }))).toEqual({ ...FULL, effect: "not_started" });
    expect(fs.existsSync(paths.controllerLockPath)).toBe(false);
  });

  it("`auth fence inspect` names the disk only when it caused the failure, and keeps every other refusal", async () => {
    const paths = fixture();
    writeFileSync(paths.databasePath, "not a database", { mode: 0o600 });
    const inspect = async () => ((await failure(runAuthCommand(["fence", "inspect"], paths, { write() {} }))) as Error & { code: string }).code;
    expect(await inspect()).toBe("security_fence_pending");
    const lock = acquireControllerLock(paths.controllerLockPath);
    try { expect(await inspect()).toBe("security_fence_owner_running"); } finally { lock.release(); }
    // After the controller lock the failure arrives as `security_fence_pending`, with the disk as its cause.
    fillDisk("store");
    expect(await inspect()).toBe("database_unavailable");
  });
});

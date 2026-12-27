import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync, lstatSync, rmdirSync, type Stats } from "node:fs";
import { uptime } from "node:os";
import { privateDirectory, privateFile, syncDirectory } from "./private-storage";
import { parseProcessStat } from "./resource-monitor";
import { dirname } from "node:path";

/** Which process a PID named when it was recorded. Linux only; a PID alone is handed out again, above all after a reboot. */
interface ProcessIdentity {
  bootId: string;
  /** A PID and its start time mean something only inside this namespace. */
  pidNamespace: string;
  startTicks: number;
}

interface LockRecord {
  pid: number;
  token: string;
  startedAt: string;
  /** Absent in the record of an earlier release and outside Linux. */
  process?: ProcessIdentity;
}

// Written records fit in 256 bytes (two UUIDs, an ISO date and small numbers); leave ample format margin.
const MAX_LOCK_RECORD_BYTES = 512;

export interface ControllerLock {
  /** Read-only, sticky ownership check; detects accidental loss, not a hostile same-UID process. */
  held(): boolean;
  release(): void;
}

export class ControllerAlreadyRunningError extends Error {
  constructor(readonly pid: number) {
    super(`Worktree Control is already running (PID ${pid}). Stop it before starting another controller.`);
    this.name = "ControllerAlreadyRunningError";
  }
}

/** Locks this module issued, with the path each was acquired at. A structural copy is never one of them. */
const issued = new WeakMap<ControllerLock, string>();

export function acquireControllerLock(path: string): ControllerLock {
  privateDirectory(dirname(path));
  const identity = ownIdentity();
  const record: LockRecord = { pid: process.pid, token: randomUUID(), startedAt: new Date().toISOString(), ...(identity ? { process: identity } : {}) };
  // Durable before it gets the lock's name, so a loss of power leaves a complete lock or none.
  // Written outside the guard: a synchronization in there would make the guard itself durable.
  const prepared = `${path}.${record.token}.new`;
  let acquired: Stats;
  try {
    const descriptor = openSync(prepared, "wx", 0o600);
    try { writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8"); fsyncSync(descriptor); acquired = fstatSync(descriptor); } finally { closeSync(descriptor); }
    withAcquisition(path, () => {
      refuseLiveOwner(path);
      renameSync(prepared, path);
    });
  } catch (error) {
    try { rmSync(prepared, { force: true }); } catch { /* Preserve the original failure. */ }
    throw error;
  }
  const lock = issue(path, record, acquired);
  try { syncDirectory(dirname(path)); } catch (error) { lock.release(); throw error; }
  issued.set(lock, path);
  return lock;
}

/**
 * True only for a lock this module issued that is still held now (`held()`),
 * acquired at a path other than `except`. Proof of ownership for a caller that
 * must not accept an object merely shaped like a lock, or the same lock twice.
 */
export function heldControllerLock(lock: unknown, except?: string): boolean {
  if (typeof lock !== "object" || lock === null) return false;
  const path = issued.get(lock as ControllerLock);
  return path !== undefined && path !== except && (lock as ControllerLock).held();
}

/**
 * Serializes publication and stale replacement. It is held for a moment and never synchronized. One left behind by a
 * crash in that moment needs a person: two starts that both removed it as stale could remove each other's.
 */
function withAcquisition<T>(path: string, operation: () => T): T {
  const guard = `${path}.acquiring`;
  try { mkdirSync(guard, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Ownership acquisition is in progress or was interrupted. Retry; if no controller or offline command runs, remove the empty directory ${guard}.`);
    throw error;
  }
  try { return operation(); } finally { rmdirSync(guard); }
}

function issue(path: string, record: LockRecord, acquired: Stats): ControllerLock {
  let released = false;
  let lost = false;
  return {
    held() {
      if (released || lost) return false;
      let fd: number | undefined;
      try {
        // Use the acquisition reader's safety rules without its permission repair.
        privateFile(path, false, true);
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = fstatSync(fd);
        const safe = (stat: typeof opened) => stat.isFile() && stat.nlink === 1
          && (!process.getuid || stat.uid === process.getuid()) && (stat.mode & 0o7777) === 0o600
          && stat.dev === acquired.dev && stat.ino === acquired.ino
          && stat.size > 0 && stat.size <= MAX_LOCK_RECORD_BYTES;
        if (!safe(opened)) { lost = true; return false; }
        // One fixed-size read: a growing file cannot extend this synchronous check.
        const bytes = Buffer.alloc(MAX_LOCK_RECORD_BYTES);
        const size = readSync(fd, bytes, 0, bytes.length, 0);
        const after = fstatSync(fd), named = lstatSync(path);
        const current = parseLock(bytes.subarray(0, size).toString("utf8"));
        lost = size !== opened.size || ![after, named].every(stat => safe(stat)
          && stat.size === opened.size && stat.mtimeMs === opened.mtimeMs && stat.ctimeMs === opened.ctimeMs)
          || current?.pid !== record.pid || current?.token !== record.token;
      } catch { lost = true; }
      finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { lost = true; } }
      }
      return !lost;
    },
    release() {
      if (released) return;
      released = true;
      try {
        if (readLock(path)?.token === record.token) unlinkSync(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    },
  };
}

/** Under the guard: returns when `path` is free or its lock is certainly left over, and throws otherwise. */
function refuseLiveOwner(path: string): void {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const current = readLock(path);
  if (current) {
    if (ownerAlive(current)) throw new ControllerAlreadyRunningError(current.pid);
    return;
  }
  // Earlier releases did not synchronize the lock: after a loss of power it can be there without its content.
  // Nothing that ran before this boot still owns anything.
  if (/^\0*$/.test(readFileSync(path, "utf8")) && stat.mtimeMs < bootTime()) return;
  throw new Error("Ownership lock is incomplete or unrecognized. Inspect it before removal.");
}

function ownerAlive(record: LockRecord): boolean {
  const here = ownIdentity(), there = record.process;
  if (here && there) {
    if (there.bootId !== here.bootId) return false;
    if (there.pidNamespace === here.pidNamespace) {
      const startTicks = processStartTicks(record.pid);
      if (startTicks !== null) return startTicks === there.startTicks;
    }
  }
  // This PID in a record from before this process is a dead predecessor's. On Linux only one from before this boot:
  // since then it can also be the live owner in another PID namespace, such as a container with the same data.
  if (!there && record.pid === process.pid && Date.parse(record.startedAt) < (here ? bootTime() : performance.timeOrigin)) return false;
  return processExists(record.pid);
}

function bootTime(): number {
  return Date.now() - uptime() * 1000;
}

function ownIdentity(): ProcessIdentity | null {
  if (process.platform !== "linux") return null;
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const pidNamespace = readlinkSync("/proc/self/ns/pid");
    const startTicks = processStartTicks(process.pid);
    return bootId && pidNamespace && startTicks !== null ? { bootId, pidNamespace, startTicks } : null;
  } catch { return null; }
}

function processStartTicks(pid: number): number | null {
  try { return parseProcessStat(readFileSync(`/proc/${pid}/stat`, "utf8"))?.startTicks ?? null; } catch { return null; }
}

function readLock(path: string): LockRecord | null {
  try {
    privateFile(path);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Ownership lock must be a regular file without aliases.");
    return parseLock(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function parseLock(value: string): LockRecord | null {
  try {
    const parsed = JSON.parse(value) as Partial<LockRecord>;
    return typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0 && typeof parsed.token === "string" && parsed.token.length > 0 && typeof parsed.startedAt === "string"
      ? { pid: parsed.pid, token: parsed.token, startedAt: parsed.startedAt, ...(isIdentity(parsed.process) ? { process: parsed.process } : {}) }
      : null;
  } catch {
    return null;
  }
}

function isIdentity(value: unknown): value is ProcessIdentity {
  const identity = value as Partial<ProcessIdentity> | null | undefined;
  return typeof identity?.bootId === "string" && typeof identity.pidNamespace === "string" && Number.isSafeInteger(identity.startTicks);
}

function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";

function owned(uid: number): boolean { return !process.getuid || uid === process.getuid(); }
/** `at` names the directory to correct. */
function unsafe(at?: string): never {
  throw new Error(`Unsafe data path or permissions${at ? ` at ${at}` : ""}. Use a private directory owned by the current user; inspect aliases and ownership before retrying.`);
}
/** Whoever can write to an ancestor can replace everything below it. */
function writableAncestor(at: string): never {
  throw new Error(`Unsafe data path or permissions: group or others can write to ${at}. Remove that permission (chmod go-w) before retrying.`);
}

/** Validate a CLI destination before opening SQLite or changing a service definition. No writes. */
export function validatePrivateDirectory(input: string): void {
  const absolute = resolve(input);
  let ancestor = absolute;
  for (;;) {
    try { lstatSync(ancestor); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      ancestor = dirname(ancestor);
    }
  }
  const canonical = realpathSync(ancestor);
  assertAncestors(canonical);
  const stat = lstatSync(canonical);
  if (!stat.isDirectory() || (ancestor === absolute && (!owned(stat.uid) || (stat.mode & 0o077)))) unsafe(canonical);
  accessSync(canonical, constants.W_OK | constants.X_OK);
}

/** Canonical directory aliases are allowed, but writable untrusted ancestors are not. */
export function privateDirectory(input: string): string {
  const absolute = resolve(input);
  const missing: string[] = [];
  let ancestor = absolute;
  for (;;) {
    try { lstatSync(ancestor); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(ancestor);
      ancestor = dirname(ancestor);
    }
  }
  assertAncestors(realpathSync(ancestor));
  for (const path of missing.reverse()) {
    mkdirSync(path, { mode: 0o700 });
    try { syncDirectory(dirname(path)); }
    catch (error) {
      // Remove only our still-empty unpublished directory so retry recreates
      // and synchronizes its entry. Never remove another caller's contents.
      try { rmdirSync(path); } catch { /* Preserve the synchronization failure. */ }
      throw error;
    }
  }
  const canonical = realpathSync(absolute);
  assertAncestors(canonical);
  const stat = lstatSync(canonical);
  if (!stat.isDirectory() || !owned(stat.uid) || (stat.mode & 0o077)) unsafe(canonical);
  return canonical;
}

function assertAncestors(path: string): void {
  for (let current = path; ; current = dirname(current)) {
    const stat = lstatSync(current);
    if (!stat.isDirectory()) unsafe(current);
    // System temporary directories are sticky; their individual data directories must be private.
    if ((stat.mode & 0o022) && !(stat.mode & 0o1000)) writableAncestor(current);
    if (current === parse(current).root) break;
  }
}

/** Narrow only the explicitly selected owned data file; never follow links. */
export function privateFile(path: string, optional = false, validateOnly = false): void {
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isFile() || stat.nlink !== 1 || !owned(stat.uid)) {
    throw new Error("Data file must be owned by the current user and be a regular file without symlink or hardlink aliases.");
  }
  if (validateOnly) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !owned(opened.uid) || opened.dev !== stat.dev || opened.ino !== stat.ino) unsafe();
    if ((opened.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
  } finally { closeSync(fd); }
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Atomic journal replacement. Never infer success from a rename without fsync. */
export function durableJson(path: string, value: unknown): void {
  const temporary = join(dirname(path), `.journal-${randomUUID()}`);
  let published = false;
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, path); published = true; syncDirectory(dirname(path));
  } finally {
    if (!published) { try { rmSync(temporary, { force: true }); } catch { /* Preserve the original failure. */ } }
  }
}

/** New sensitive inputs reject aliases rather than repairing permissions or following parents. */
export function validateSensitivePath(path: string, excludedRoots: readonly string[] = [], allowMissing = false): void {
  if (!isAbsolute(path)) unsafe();
  const absolute = resolve(path);
  // Validate the same spelling passed to the kernel: link/../file can traverse
  // a symlink even when lexical normalization removes that component.
  if (absolute !== path) unsafe();
  for (const root of excludedRoots) {
    const inside = relative(resolve(root), absolute);
    if (!inside || (inside !== ".." && !inside.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(inside))) unsafe();
  }
  let current = absolute, first = true;
  for (let depth = 0; ; depth++) {
    if (depth > 128) unsafe();
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) unsafe();
      if (!first) {
        if (!stat.isDirectory() || ((stat.mode & 0o022) && !(stat.mode & 0o1000))) unsafe();
        if (stat.uid !== 0 && !owned(stat.uid)) unsafe();
        if (current === dirname(absolute) && (!owned(stat.uid) || (stat.mode & 0o077))) unsafe();
        if (existsSync(join(current, ".git"))) unsafe();
      }
    } catch (error) {
      if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (current === dirname(current)) break;
    current = dirname(current); first = false;
  }
}

/** Fixed allocation, no-follow/nonblocking descriptor read, checked before AND after reading. */
export function readPrivateBoundedFile(path: string, maxBytes: number, excludedRoots: readonly string[] = [], allowEmpty=false): Buffer {
  validateSensitivePath(path,excludedRoots);
  return readPrivateDescriptor(path,maxBytes,allowEmpty);
}

/** A live owner pins the already validated private parent. Every read still
 * checks the no-follow descriptor, named inode, ownership, mode and byte bound.
 * An ancestor can be changed only by the trusted OS owner; replacing or opening
 * up the pinned directory invalidates this reader. */
export function privateBoundedFileReader(path:string,maxBytes:number):()=>Buffer {
  validateSensitivePath(path);
  const parent=dirname(path), pinned=lstatSync(parent);
  const check=()=>{
    const current=lstatSync(parent);
    if(!current.isDirectory() || !owned(current.uid) || (current.mode&0o077) || current.dev!==pinned.dev || current.ino!==pinned.ino) unsafe();
  };
  return ()=>{check();const bytes=readPrivateDescriptor(path,maxBytes,false);check();return bytes;};
}

function readPrivateDescriptor(path:string,maxBytes:number,allowEmpty:boolean):Buffer {
  let fd: number | undefined;
  try {
    const before = lstatSync(path);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    const safe = (stat: typeof opened) => stat.isFile() && stat.nlink === 1 && owned(stat.uid)
      && (stat.mode & 0o077) === 0 && (allowEmpty ? stat.size >= 0 : stat.size > 0) && stat.size <= maxBytes;
    if (!safe(before) || !safe(opened) || before.dev !== opened.dev || before.ino !== opened.ino) unsafe();
    const bytes = Buffer.alloc(maxBytes + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (!read) break;
      size += read;
    }
    const after = fstatSync(fd), named = lstatSync(path);
    for (const stat of [after, named]) {
      if (!safe(stat) || stat.dev !== opened.dev || stat.ino !== opened.ino || stat.size !== opened.size
        || stat.mtimeMs !== opened.mtimeMs || stat.ctimeMs !== opened.ctimeMs) unsafe();
    }
    if (size !== opened.size || size > maxBytes) unsafe();
    return bytes.subarray(0, size);
  } catch { return unsafe(); }
  finally { if (fd !== undefined) closeSync(fd); }
}

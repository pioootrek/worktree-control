import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, rmdirSync, unlinkSync, writeSync, type Stats,
} from "node:fs";
import { join, resolve } from "node:path";

import { authenticationModes, type AuthenticationMode } from "@/shared/contracts/operations";
import { syncDirectory, validatePrivateDirectory } from "../server/private-storage";

/**
 * The online unix operator's coordination session, as the CLI keeps it
 * between commands (D1c-2). The binding is implicit: the actor is the
 * operator over the private unix listener, so the file stores only the facts
 * the controller compares, never a credential. The file is a cache of one
 * server-issued session; the controller stays the authority and refuses a
 * stale or foreign one.
 */
export type OperatorSessionFile = {
  readonly sessionId: string;
  readonly secret: string;
  readonly installationId: string;
  readonly mode: AuthenticationMode;
  readonly policyGeneration: number;
};

/** The published name inside the state directory. */
export const OPERATOR_SESSION_FILE_NAME = "operator-session.json";
/**
 * The mutation guard beside it: a directory that `save` and `remove` create
 * exclusively and remove when they finish. A command that stops in between
 * leaves it, and later mutations are refused as busy until the operator
 * checks that no command is running and removes the empty directory. It is
 * never taken over automatically, and it is not the controller lock.
 */
export const OPERATOR_SESSION_GUARD_NAME = ".operator-session.lock";
/** Upper bound of a stored file; a canonical record is under 400 bytes. */
export const OPERATOR_SESSION_FILE_LIMIT = 1024;

export type OperatorSessionFileErrorCode =
  | "invalid" | "malformed" | "unsafe" | "exists" | "busy" | "changed" | "unavailable" | "unsupported";

const MESSAGES: Readonly<Record<OperatorSessionFileErrorCode, string>> = Object.freeze({
  invalid: "The operator session value is invalid and was not saved.",
  malformed: "The operator session file is incomplete or malformed and was not used.",
  unsafe: "The operator session file or its state directory is unsafe. Both must be owned by the current user and private, the directory must not be a symlink, and the file must be a regular file without symlink or hardlink aliases.",
  exists: "An operator session file already exists. Close that session before opening another.",
  busy: `Another command is changing the operator session file. If none is running, one stopped before finishing: check, then remove the empty ${OPERATOR_SESSION_GUARD_NAME} directory in the state directory.`,
  changed: "The operator session file changed while it was read. Retry the command.",
  unavailable: "The operator session file or its state directory could not be accessed.",
  unsupported: "Operator session files require a unix user identity.",
});

/**
 * A refusal that names neither the path nor any file content. No underlying
 * filesystem error is attached, because those carry the path.
 */
export class OperatorSessionFileError extends Error {
  constructor(readonly code: OperatorSessionFileErrorCode) {
    super(MESSAGES[code]);
    this.name = "OperatorSessionFileError";
  }
}

const FORMAT = "worktree-control-operator-session";
const VERSION = 1;
/** `randomUUID`'s lowercase version-4 form, as `createCoordinationSecret` issues it. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** `wcs_<36-character session ID>_<64 hex>`. */
const SECRET_LENGTH = 105;
const SESSION_KEYS = Object.freeze(["sessionId", "secret", "installationId", "mode", "policyGeneration"] as const);
const FILE_KEYS = Object.freeze(["format", "version", ...SESSION_KEYS]);

const fail = (code: OperatorSessionFileErrorCode): never => { throw new OperatorSessionFileError(code); };
const errno = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && typeof (error as NodeJS.ErrnoException).code === "string"
    ? (error as NodeJS.ErrnoException).code : undefined;

function uid(): number {
  if (typeof process.getuid !== "function") fail("unsupported");
  return process.getuid!();
}

/** Every filesystem failure becomes a fixed refusal; module refusals pass through unchanged. */
function guarded<T>(work: () => T): T {
  try { return work(); } catch (error) {
    if (error instanceof OperatorSessionFileError) throw error;
    return fail(errno(error) === "ELOOP" ? "unsafe" : "unavailable");
  }
}

// ---------------------------------------------------------------------------
// Values

/**
 * The own data properties of a plain record whose keys are exactly `keys`;
 * `undefined` for accessors, inherited or symbol keys, and extra or missing
 * keys. Each value is read once, from its descriptor.
 */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !own.every(key => typeof key === "string" && keys.includes(key))) return undefined;
  const record: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) return undefined;
    record[key] = descriptor.value;
  }
  return record;
}

/** A frozen copy of a valid session, or `undefined`. The secret must embed the same session ID. */
function sessionOf(record: Record<string, unknown> | undefined): OperatorSessionFile | undefined {
  if (!record) return undefined;
  const { sessionId, secret, installationId, mode, policyGeneration } = record;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return undefined;
  if (typeof secret !== "string" || secret.length !== SECRET_LENGTH || !secret.startsWith(`wcs_${sessionId}_`)
    || !HEX64.test(secret.slice(SECRET_LENGTH - 64))) return undefined;
  if (typeof installationId !== "string" || !HEX64.test(installationId)) return undefined;
  if (typeof mode !== "string" || !(authenticationModes as readonly string[]).includes(mode)) return undefined;
  if (!Number.isSafeInteger(policyGeneration) || (policyGeneration as number) < 0) return undefined;
  return Object.freeze({ sessionId, secret, installationId, mode: mode as AuthenticationMode, policyGeneration: policyGeneration as number });
}

/** The only accepted byte form: one JSON line in fixed key order, ending in a newline. */
function serialize(session: OperatorSessionFile): Buffer {
  const { sessionId, secret, installationId, mode, policyGeneration } = session;
  return Buffer.from(`${JSON.stringify({ format: FORMAT, version: VERSION, sessionId, secret, installationId, mode, policyGeneration })}\n`, "utf8");
}

/** Accepts the canonical form alone: a truncated, padded, reordered or duplicated record is refused, never repaired. */
function decode(bytes: Buffer): OperatorSessionFile {
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return fail("malformed"); }
  const record = exactRecord(parsed, FILE_KEYS);
  if (!record || record.format !== FORMAT || record.version !== VERSION) return fail("malformed");
  const session = sessionOf(exactRecord(Object.fromEntries(SESSION_KEYS.map(key => [key, record[key]])), SESSION_KEYS));
  if (!session || !serialize(session).equals(bytes)) return fail("malformed");
  return session;
}

// ---------------------------------------------------------------------------
// Filesystem

type Pinned = { readonly path: string; readonly dev: number; readonly ino: number };

const sameInode = (left: Stats, right: { readonly dev: number; readonly ino: number }) => left.dev === right.dev && left.ino === right.ino;
const privateDirectory = (stat: Stats) => stat.isDirectory() && stat.uid === uid() && (stat.mode & 0o077) === 0;
/** Exactly one name, owned, mode 0600: a publication's transient second link fails closed too. */
const safeFile = (stat: Stats) => stat.isFile() && stat.nlink === 1 && stat.uid === uid() && (stat.mode & 0o7777) === 0o600;
const unchanged = (stat: Stats, opened: Stats) => sameInode(stat, opened) && stat.size === opened.size
  && stat.mtimeMs === opened.mtimeMs && stat.ctimeMs === opened.ctimeMs;

/**
 * The state directory, pinned by device and inode. Its final component must
 * be the directory itself, not a symlink; aliases among its ancestors resolve
 * as the controller resolves them, and every ancestor must be closed to other
 * writers unless sticky. The directory must be owned by the current user and
 * private. A missing directory is `undefined` when `allowMissing`.
 */
function stateDirectory(directory: string, allowMissing: boolean): Pinned | undefined {
  uid();
  if (typeof directory !== "string" || directory.length === 0 || directory.includes("\0")) return fail("unsafe");
  return guarded(() => {
    const absolute = resolve(directory);
    let named: Stats;
    try { named = lstatSync(absolute); } catch (error) {
      if (errno(error) === "ENOENT" && allowMissing) return undefined;
      throw error;
    }
    if (!named.isDirectory()) fail("unsafe");
    const path = realpathSync(absolute);
    try { validatePrivateDirectory(path); } catch { return fail("unsafe"); }
    const stat = lstatSync(path);
    if (!privateDirectory(stat) || !sameInode(stat, named)) fail("unsafe");
    return { path, dev: stat.dev, ino: stat.ino };
  });
}

/** The pinned directory is still the same private directory. */
function recheck(pinned: Pinned): void {
  const stat = lstatSync(pinned.path);
  if (!privateDirectory(stat) || !sameInode(stat, pinned)) fail("unsafe");
}

/**
 * The complete published bytes with the inode they came from, or `null` when
 * no file is published. The name must be a safe regular file before opening;
 * the no-follow, nonblocking descriptor must name that inode; after reading,
 * the descriptor and the name must still show it unchanged and the bytes
 * read must equal its size. A removal observed meanwhile reads as absent;
 * any other change is a refusal, never a retry.
 */
function readPublished(pinned: Pinned): { readonly bytes: Buffer; readonly stat: Stats } | null {
  const path = join(pinned.path, OPERATOR_SESSION_FILE_NAME);
  let before: Stats;
  try { before = lstatSync(path); } catch (error) {
    if (errno(error) === "ENOENT") return null;
    throw error;
  }
  if (!safeFile(before)) fail("unsafe");
  if (before.size === 0 || before.size > OPERATOR_SESSION_FILE_LIMIT) fail("malformed");
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if (errno(error) === "ENOENT") return null;
    throw error;
  }
  try {
    const opened = fstatSync(fd);
    // Times too, so a reused inode number of a replacement is not taken for the file checked by name.
    if (!unchanged(opened, before)) fail("changed");
    if (!safeFile(opened)) fail("unsafe");
    const bytes = Buffer.alloc(OPERATOR_SESSION_FILE_LIMIT + 1);
    let size = 0;
    while (size < bytes.length) {
      const read = readSync(fd, bytes, size, bytes.length - size, null);
      if (!read) break;
      size += read;
    }
    const after = fstatSync(fd);
    let named: Stats;
    try { named = lstatSync(path); } catch (error) {
      if (errno(error) === "ENOENT") return null;
      throw error;
    }
    if (!unchanged(after, opened) || !unchanged(named, opened) || size !== opened.size) fail("changed");
    recheck(pinned);
    return { bytes: bytes.subarray(0, size), stat: opened };
  } finally { closeSync(fd); }
}

/** Runs a mutation while holding the exclusive guard; contention is refused, never waited on or broken. */
function mutate(pinned: Pinned, work: () => void): void {
  const guard = join(pinned.path, OPERATOR_SESSION_GUARD_NAME);
  try { mkdirSync(guard, { mode: 0o700 }); } catch (error) {
    if (errno(error) === "EEXIST") fail("busy");
    throw error;
  }
  try {
    recheck(pinned);
    work();
  } finally {
    // A guard that cannot be removed refuses the next mutation as busy.
    try { rmdirSync(guard); } catch { /* Preserve the operation's own result. */ }
  }
}

function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) fail("unavailable");
    offset += written;
  }
}

// ---------------------------------------------------------------------------
// Public operations

/**
 * The operator session saved in the state directory, or `null` when the
 * directory or the file is absent. Never repairs and never retries: an unsafe
 * file or directory, any hardlink, an oversize, partial or noncanonical
 * record, a secret naming another session ID, and a file that changes while
 * it is read are refusals.
 */
export function readOperatorSession(directory: string): OperatorSessionFile | null {
  const pinned = stateDirectory(directory, true);
  if (!pinned) return null;
  return guarded(() => {
    const published = readPublished(pinned);
    return published && decode(published.bytes);
  });
}

/**
 * Publishes a new session file under the guard, never replacing an entry: the
 * complete record is written and synchronized under a fresh private name
 * created with `O_EXCL | O_NOFOLLOW`, then hard-linked to the published name,
 * which fails on any existing entry, a dangling symlink included. The private
 * name is removed and the directory synchronized. The state directory must
 * exist: online commands follow the controller, which creates it. A failure
 * after the link leaves the complete file published; a command that stops
 * before removing its private name leaves a hardlinked file that every read
 * refuses until the `.operator-session-*.tmp` alias is deleted.
 */
export function saveOperatorSession(directory: string, value: OperatorSessionFile): void {
  const session = sessionOf(exactRecord(value, SESSION_KEYS));
  if (!session) fail("invalid");
  const bytes = serialize(session!);
  const pinned = stateDirectory(directory, false)!;
  guarded(() => mutate(pinned, () => {
    const published = join(pinned.path, OPERATOR_SESSION_FILE_NAME);
    const temporary = join(pinned.path, `.operator-session-${randomUUID()}.tmp`);
    let created = false;
    try {
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      try {
        // The creation mode is narrowed by the umask; the published mode is exactly 0600.
        fchmodSync(fd, 0o600);
        writeAll(fd, bytes);
        fsyncSync(fd);
        const written = fstatSync(fd);
        if (!safeFile(written) || written.size !== bytes.length) fail("unsafe");
      } finally { closeSync(fd); }
      recheck(pinned);
      try { linkSync(temporary, published); } catch (error) {
        if (errno(error) === "EEXIST") fail("exists");
        throw error;
      }
    } finally {
      if (created) unlinkSync(temporary);
    }
    syncDirectory(pinned.path);
  }));
}

/**
 * Removes the session file, under the guard, only while it holds exactly
 * `expected`. A missing file, or a valid file of another session, is left as
 * it is: a command that closed an old session never removes its replacement.
 * The name is checked once more for the same unchanged inode immediately
 * before the unlink; a malformed or unsafe file is refused and kept.
 */
export function removeOperatorSession(directory: string, expected: OperatorSessionFile): void {
  const session = sessionOf(exactRecord(expected, SESSION_KEYS));
  if (!session) fail("invalid");
  const wanted = serialize(session!);
  const pinned = stateDirectory(directory, true);
  if (!pinned) return;
  guarded(() => mutate(pinned, () => {
    const current = readPublished(pinned);
    if (!current) return;
    if (!current.bytes.equals(wanted)) { decode(current.bytes); return; }
    const path = join(pinned.path, OPERATOR_SESSION_FILE_NAME);
    const named = lstatSync(path);
    if (!safeFile(named) || !unchanged(named, current.stat)) fail("changed");
    unlinkSync(path);
    syncDirectory(pinned.path);
  }));
}

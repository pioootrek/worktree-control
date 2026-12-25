import { createHash } from "node:crypto";
import { constants, lstatSync } from "node:fs";
import { lstat, open, opendir, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { KnowledgeError } from "./knowledge-error";
import { ProjectTransferError } from "./project-transfer-error";

const READ_BYTES = 1024 * 1024;
const TURN_MS = 10;

/** Gives the event loop a turn once the caller has worked for about ten milliseconds, and throws the signal's reason when it was aborted. */
export type Pause = () => Promise<void>;
export function pacer(signal?: AbortSignal): Pause {
  let since = performance.now();
  return async () => {
    signal?.throwIfAborted();
    if (performance.now() - since < TURN_MS) return;
    await new Promise(done => setImmediate(done));
    signal?.throwIfAborted();
    since = performance.now();
  };
}

export interface ReadFile { data: Buffer; sha256: string }

/**
 * Reads a regular file from one descriptor: the checks and the bytes cannot
 * belong to different files. A bundle's file must also be its only link
 * (`singleLink`).
 */
export async function readRegularFile(path: string, options: { maximum: number; singleLink?: boolean }, pause: Pause): Promise<ReadFile> {
  let handle: FileHandle;
  // O_NONBLOCK: opening a FIFO must fail the check below, not wait for a writer.
  try { handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch { throw new KnowledgeError("invalid_request", "A transfer file is missing or cannot be opened safely."); }
  try {
    const info = await handle.stat();
    if (!info.isFile() || (options.singleLink && info.nlink !== 1)) throw new KnowledgeError("invalid_request", "A transfer file is not a regular file of its own.");
    if (info.size > options.maximum) throw new KnowledgeError("limit_exceeded", "A transfer file is larger than its limit.");
    const data = Buffer.allocUnsafe(info.size), hash = createHash("sha256");
    for (let position = 0; position < data.length;) {
      const { bytesRead } = await handle.read(data, position, Math.min(READ_BYTES, data.length - position), position);
      if (!bytesRead) throw new ProjectTransferError("bundle_integrity", "A transfer file changed while it was read.");
      hash.update(data.subarray(position, position + bytesRead));
      position += bytesRead;
      await pause();
    }
    if ((await handle.stat()).size !== data.length) throw new ProjectTransferError("bundle_integrity", "A transfer file changed while it was read.");
    return { data, sha256: hash.digest("hex") };
  } finally { await handle.close(); }
}

/** Writes a new private file and syncs it. Returns its size and digest. */
export async function writePrivateFile(path: string, pieces: AsyncIterable<string | Uint8Array> | Iterable<string | Uint8Array>, maximum: number, tooLarge: () => Error) {
  const handle = await open(path, "wx", 0o600), hash = createHash("sha256");
  let size = 0;
  try {
    for await (const piece of pieces) {
      const bytes = typeof piece === "string" ? Buffer.from(piece) : piece;
      size += bytes.byteLength;
      if (size > maximum) throw tooLarge();
      hash.update(bytes);
      await handle.writeFile(bytes);
    }
    await handle.sync();
  } finally { await handle.close(); }
  return { size, sha256: hash.digest("hex") };
}

/** The place of a new export: its existing parent directory, in none of the `closed` directories, and a name nothing has there. */
export async function exportPlace(destination: string, closed: readonly string[]): Promise<{ parent: string; target: string; name: string }> {
  const absolute = resolve(destination), name = basename(absolute);
  let parent: string;
  try {
    parent = await realpath(dirname(absolute));
    if (!(await stat(parent)).isDirectory()) throw new Error();
    for (const directory of closed) if (`${parent}${sep}`.startsWith(`${await realDirectory(directory)}${sep}`)) throw new Error();
  } catch { throw new ProjectTransferError("transfer_directory_unusable", "The export's parent directory does not exist or cannot be used."); }
  const target = join(parent, name);
  assertAbsent(target);
  return { parent, target, name };
}

/** The real path of a directory; the given one while it does not exist, when nothing can be in it either. */
const realDirectory = (directory: string) => realpath(directory).catch((error: unknown) => {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(directory);
  throw error;
});

export function assertAbsent(target: string): void {
  try { lstatSync(target); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new ProjectTransferError("transfer_directory_unusable", "The export destination cannot be inspected.");
  }
  throw new ProjectTransferError("export_destination_exists", "Export destination already exists.");
}

export async function bundleRoot(source: string): Promise<string> {
  const root = resolve(source);
  try { if (!(await lstat(root)).isDirectory()) throw new Error(); }
  catch { throw new ProjectTransferError("transfer_directory_unusable", "Export root is unsafe."); }
  return root;
}

/**
 * Refuses a bundle that holds anything but its two JSON files and the
 * attachment objects its manifest declares (`attachments/<2 digits>/<sha256>`).
 * It stops at the first undeclared entry, so the walk is bounded by the manifest.
 */
export async function assertOnlyDeclaredEntries(root: string, objects: readonly string[], pause: Pause): Promise<void> {
  const files = new Set(["manifest.json", "project.json", ...objects.map(sha => `attachments/${sha.slice(0, 2)}/${sha}`)]);
  const directories = new Set(objects.flatMap(sha => ["attachments", `attachments/${sha.slice(0, 2)}`]));
  for (const directory of ["", ...directories]) {
    let entries;
    try {
      if (directory && !(await lstat(join(root, directory))).isDirectory()) throw new Error();
      entries = await opendir(join(root, directory));
    } catch { throw new KnowledgeError("invalid_request", "A declared directory of the export is missing or unsafe."); }
    for await (const entry of entries) {
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (!(entry.isFile() ? files : entry.isDirectory() ? directories : new Set()).has(path)) {
        throw new ProjectTransferError("bundle_unexpected_entry", "The export contains an entry its manifest does not declare.");
      }
      await pause();
    }
  }
}

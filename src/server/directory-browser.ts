import type { Dirent } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DIRECTORY_ENTRIES_MAX, type SystemResult } from "@/shared/contracts/system-results";
import { OperationError } from "./modules/operations";

type DirectoryListing = SystemResult<"directory.browse">;
type DirectoryEntry = DirectoryListing["directories"][number];

/** Entries read from one directory before the listing is cut, so a huge directory costs bounded time and memory. */
const SCAN_LIMIT = 20_000;
/** For each of the two lists: together with the paths in the header they stay below the result bound. */
const LIST_BYTES = 100 * 1024;
const CERTIFICATE = /\.(?:pem|crt|cer|key)$/i;
/** Not representable in the contract: control characters, and names that are not UTF-8. */
const UNREPRESENTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufffd]/;
const collator = new Intl.Collator(undefined, { sensitivity: "base" });

function inside(root: string, path: string): boolean {
  const relativePath = relative(root, path);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

function refusal(error: unknown): OperationError {
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case "ENOENT": case "ENOTDIR": return new OperationError("not_found", "directory_not_found");
    case "EACCES": case "EPERM": return new OperationError("forbidden", "directory_not_readable");
    default: return new OperationError("unavailable", "directory_unavailable");
  }
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw new OperationError("unavailable", "request_cancelled", { retry: "retry" });
}

/**
 * Whether `path`, which has no real path, is missing below `root` itself. A
 * link that does not resolve counts as leaving the root: its target is unknown.
 */
async function missingInside(root: string, path: string, signal: AbortSignal): Promise<boolean> {
  for (let current = path; current !== dirname(current); current = dirname(current)) {
    assertActive(signal);
    if ((await lstat(current).catch(() => null))?.isSymbolicLink()) return false;
    const parent = await realpath(dirname(current)).catch(() => null);
    if (parent !== null) return inside(root, parent);
  }
  return false;
}

/** Lists directories below one configured root, compared by real path. */
export class DirectoryBrowser {
  constructor(private readonly configuredRoot: string) {}

  async list(requestedPath: string | undefined, certificates: boolean, signal: AbortSignal): Promise<DirectoryListing> {
    assertActive(signal);
    let root: string;
    try { root = await realpath(this.configuredRoot); }
    catch { throw new OperationError("unavailable", "browse_root_unavailable"); }
    const requested = resolve(requestedPath ?? root);
    let current: string;
    try { current = await realpath(requested); } catch (error) {
      // The answer must not tell whether a path outside the root exists, by its own name or through a link.
      if (!await missingInside(root, requested, signal)) throw new OperationError("forbidden", "directory_not_allowed");
      throw refusal(error);
    }
    if (!inside(root, current)) throw new OperationError("forbidden", "directory_not_allowed");

    const directories: string[] = [], files: string[] = [];
    let truncated = false;
    try {
      let read = 0;
      for await (const entry of await opendir(current)) {
        assertActive(signal);
        if (++read > SCAN_LIMIT) { truncated = true; break; }
        const list = this.listFor(entry, certificates, directories, files);
        if (!list) continue;
        if (UNREPRESENTABLE.test(entry.name)) truncated = true; else list.push(entry.name);
      }
    } catch (error) {
      throw error instanceof OperationError ? error : refusal(error);
    }
    assertActive(signal);

    const bounded = (names: string[]): DirectoryEntry[] => {
      const entries: DirectoryEntry[] = [];
      let bytes = 0;
      for (const name of names.sort(collator.compare)) {
        const entry = { name, path: resolve(current, name) };
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (entries.length === DIRECTORY_ENTRIES_MAX || bytes > LIST_BYTES || entry.path.length > 4096) { truncated = true; break; }
        entries.push(entry);
      }
      return entries;
    };
    const listed = { directories: bounded(directories), files: bounded(files) };
    return { root, current, parent: current === root ? null : dirname(current), ...listed, truncated };
  }

  private listFor(entry: Dirent, certificates: boolean, directories: string[], files: string[]): string[] | null {
    if (entry.isDirectory()) return directories;
    return certificates && entry.isFile() && CERTIFICATE.test(entry.name) ? files : null;
  }
}

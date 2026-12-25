import { constants, openSync, closeSync, existsSync, fstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { DevVaultError, type DevVaultKeyProvider } from "@/server/modules/dev-vault";

const KEY_BYTES = 32;

/** Explicit external files only. No creation, chmod, fallback, or host-key discovery. */
function readKeyFile(path: string | undefined, excludedRoots: readonly string[]): Buffer {
  let fd: number | undefined;
  try {
    if (!path || !isAbsolute(path)) throw new Error();
    const canonical = realpathSync(path);
    for (const root of excludedRoots) {
      const inside = relative(realpathSync(root), canonical);
      if (!inside || (!inside.startsWith("../") && inside !== ".." && !isAbsolute(inside))) throw new Error();
    }
    // A key cannot live in a Git working tree, even if currently ignored.
    let parent = dirname(canonical), visited = 0;
    for (;;) {
      if (++visited > 128 || existsSync(join(parent, ".git"))) throw new Error();
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd), checked = statSync(canonical);
    // The file opened is the one whose location was checked, even if a directory above it was swapped meanwhile.
    if (stat.dev !== checked.dev || stat.ino !== checked.ino) throw new Error();
    if (!stat.isFile() || stat.size !== KEY_BYTES || (stat.mode & 0o077) !== 0) throw new Error();
    const bytes = readFileSync(fd);
    if (bytes.length !== KEY_BYTES) throw new Error();
    return bytes;
  } catch { throw new DevVaultError("vault_unavailable"); }
  finally { if (fd !== undefined) closeSync(fd); }
}

export class ExternalFileDevVaultKeyProvider implements DevVaultKeyProvider {
  private pinned: Buffer | undefined;
  constructor(private readonly path: string | undefined, private readonly excludedRoots: readonly string[]) {}
  key(): Buffer {
    const key = readKeyFile(this.path, this.excludedRoots);
    if (this.pinned && !timingSafeEqual(this.pinned, key)) throw new DevVaultError("vault_unavailable");
    this.pinned ??= key;
    return key;
  }
}

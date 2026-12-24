import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DIRECTORY_ENTRIES_MAX } from "@/shared/contracts/system-results";
import { DirectoryBrowser } from "./directory-browser";

const directories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
const list = (root: string, path?: string, certificates = false, signal = new AbortController().signal) =>
  new DirectoryBrowser(root).list(path, certificates, signal);

describe("DirectoryBrowser", () => {
  it("returns only directories and provides bounded parent navigation", async () => {
    const root = temporaryDirectory("worktree-control-browser-");
    mkdirSync(join(root, "beta"));
    mkdirSync(join(root, "Alpha"));
    writeFileSync(join(root, "notes.txt"), "ignore");

    const listing = await list(root);
    expect(listing).toMatchObject({ parent: null, files: [], truncated: false });
    expect(listing.directories.map((entry) => entry.name)).toEqual(["Alpha", "beta"]);
    expect((await list(root, join(root, "Alpha"))).parent).toBe(root);
  });

  it("rejects direct and symlinked paths outside the configured root", async () => {
    const root = temporaryDirectory("worktree-control-browser-root-");
    const outside = temporaryDirectory("worktree-control-browser-outside-");
    symlinkSync(outside, join(root, "escape"));
    const refused = { category: "forbidden", reason: "directory_not_allowed" };

    await expect(list(root, outside)).rejects.toMatchObject(refused);
    await expect(list(root, join(root, "escape"))).rejects.toMatchObject(refused);
    await expect(list(root, dirname(root))).rejects.toMatchObject(refused);
    // A path outside answers the same whether it exists or not.
    mkdirSync(join(outside, "present"));
    for (const base of [outside, join(root, "escape")]) {
      for (const path of ["present", "missing", "missing/deeper"]) await expect(list(root, join(base, path)), path).rejects.toMatchObject(refused);
    }
    symlinkSync(join(outside, "missing"), join(root, "dangling"));
    symlinkSync(join(root, "loop"), join(root, "loop"));
    for (const path of ["dangling", "dangling/deeper", "loop"]) await expect(list(root, join(root, path)), path).rejects.toMatchObject(refused);
    expect((await list(root)).directories).toEqual([]);
  });

  it("refuses with fixed reasons that name no path", async () => {
    const root = temporaryDirectory("worktree-control-browser-refusals-");
    writeFileSync(join(root, "file"), "");
    await expect(list(root, join(root, "missing"))).rejects.toMatchObject({ category: "not_found", reason: "directory_not_found" });
    await expect(list(root, join(root, "file"))).rejects.toMatchObject({ category: "not_found", reason: "directory_not_found" });
    await expect(list(join(root, "gone"))).rejects.toMatchObject({ category: "unavailable", reason: "browse_root_unavailable" });
  });

  it("lists only certificate-related files when explicitly requested", async () => {
    const root = temporaryDirectory("worktree-control-browser-certs-");
    writeFileSync(join(root, "dev-key.pem"), "key");
    writeFileSync(join(root, "dev.crt"), "cert");
    writeFileSync(join(root, "notes.txt"), "ignore");

    expect((await list(root, undefined, true)).files.map((entry) => entry.name)).toEqual(["dev-key.pem", "dev.crt"]);
    expect((await list(root)).files).toEqual([]);
  });

  it("cuts a long listing and says so, by entries and by bytes", async () => {
    const root = temporaryDirectory("worktree-control-browser-bounds-");
    const many = join(root, "many"), long = join(root, "long");
    for (let index = 0; index <= DIRECTORY_ENTRIES_MAX; index += 1) mkdirSync(join(many, String(index).padStart(4, "0")), { recursive: true });
    const listing = await list(root, many);
    expect(listing.truncated).toBe(true);
    expect(listing.directories).toHaveLength(DIRECTORY_ENTRIES_MAX);
    expect(listing.directories[0].name).toBe("0000");

    for (let index = 0; index < 400; index += 1) mkdirSync(join(long, String(index).padStart(200, "0")), { recursive: true });
    const bounded = await list(root, long);
    expect(bounded.truncated).toBe(true);
    expect(bounded.directories.length).toBeGreaterThan(100);
    expect(Buffer.byteLength(JSON.stringify(bounded.directories))).toBeLessThanOrEqual(100 * 1024 + 2);
  });

  it("leaves a name with control characters out and marks the listing", async () => {
    const root = temporaryDirectory("worktree-control-browser-names-");
    mkdirSync(join(root, "plain"));
    mkdirSync(join(root, "line\nbreak"));
    expect(await list(root)).toMatchObject({ directories: [{ name: "plain" }], truncated: true });
  });

  it("stops when the request is cancelled", async () => {
    const root = temporaryDirectory("worktree-control-browser-abort-");
    mkdirSync(join(root, "child"));
    const refused = { category: "unavailable", reason: "request_cancelled" };
    await expect(list(root, undefined, false, AbortSignal.abort())).rejects.toMatchObject(refused);
    const controller = new AbortController();
    const listing = list(root, undefined, false, controller.signal);
    controller.abort();
    await expect(listing).rejects.toMatchObject(refused);
  });
});

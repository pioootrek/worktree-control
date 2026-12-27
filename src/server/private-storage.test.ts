import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { privateDirectory, validatePrivateDirectory } from "./private-storage";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("an unsafe data directory", () => {
  it.each([["creating", privateDirectory], ["checking", validatePrivateDirectory]])("is named when %s", (_, use) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-control-private-")));
    roots.push(root);
    const parent = join(root, "local"), data = join(parent, "data");
    mkdirSync(data, { recursive: true, mode: 0o700 });

    // As `mkdir -p` leaves ~/.local with the umask 002.
    chmodSync(parent, 0o775);
    expect(() => use(data)).toThrow(`group or others can write to ${parent}.`);
    chmodSync(parent, 0o700);
    chmodSync(data, 0o750);
    expect(() => use(data)).toThrow(`permissions at ${data}.`);
    chmodSync(data, 0o700);
    expect(() => use(data)).not.toThrow();
  });
});

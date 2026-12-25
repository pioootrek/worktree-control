import { appendFileSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readRegularFile } from "./project-transfer-files";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("a transfer file that changes while it is read", () => {
  it.each([
    ["grows", (path: string) => appendFileSync(path, "x")], ["shrinks", (path: string) => truncateSync(path, 1024)],
  ])("is refused when it %s", async (_name, change) => {
    const root = mkdtempSync(join(tmpdir(), "transfer-files-")); roots.push(root);
    const path = join(root, "project.json");
    writeFileSync(path, Buffer.alloc(3 * 1024 * 1024, 1));
    let turns = 0;
    await expect(readRegularFile(path, { maximum: 4 * 1024 * 1024 }, async () => { if (!turns++) change(path); })).rejects.toMatchObject({ reason: "bundle_integrity" });
    expect((await readRegularFile(path, { maximum: 4 * 1024 * 1024 }, async () => undefined)).data.length).toBeGreaterThan(0);
  });
});

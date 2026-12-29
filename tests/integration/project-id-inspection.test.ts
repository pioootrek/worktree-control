// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openStoreAt49 } from "../../src/server/infrastructure/sqlite/fixtures/released-schema";
import { securityFenceRoot } from "../../src/server/infrastructure/sqlite/security-fence";
import { upgradePlanPath } from "../../src/server/infrastructure/sqlite/upgrade-plan";
import { AuthenticationService } from "../../src/server/modules/authentication";

const exec = promisify(execFile);
const cli = resolve("dist/cli/index.js");
const PAST = "2025-03-01T10:00:00.000Z";
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202e]/;
type Entry = readonly [id: string, status: "active" | "archived"];
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Synthetic directories only, with a clean environment: no command can take a path of this host. */
function installation() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-id-inspection-"))); roots.push(root);
  const data = join(root, "data"), state = join(root, "state"), backups = join(root, "maintenance");
  for (const directory of [data, state]) mkdirSync(directory, { mode: 0o700 });
  const env = { NODE_ENV: "test" as const, HOME: root, PATH: process.env.PATH, LANG: "C.UTF-8", SHELL: "/bin/sh",
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_STATE_HOME: join(root, "xdg-state") };
  return { data, state, backups, env, database: join(data, "state.sqlite3") };
}
type Installation = ReturnType<typeof installation>;

/** One finite CLI command, whatever its exit code. */
async function run(f: Installation, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try { return { code: 0, ...await exec(process.execPath, [cli, ...args, "--data-dir", f.data, "--state-dir", f.state], { env: f.env, timeout: 20_000 }) }; }
  catch (error) {
    const { code, stdout, stderr } = error as { code?: unknown; stdout: string; stderr: string };
    if (typeof code !== "number") throw error;
    return { code, stdout, stderr };
  }
}

/** Knowledge projects written through the store of the fenced schema-49 installation, which accepts any of these IDs. */
function seed(f: Installation, entries: readonly Entry[], token = false) {
  const store = openStoreAt49(f.database);
  try {
    // An active installation token, so that `upgrade inspect` asks for no authentication decision.
    if (token) new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline").generateToken("integration-fixture");
    entries.forEach(([id, status], index) => store.saveKnowledgeProject({ id, name: `Fixture ${status} ${index} ${id.length}`, status, revision: 1, createdAt: PAST, updatedAt: PAST }, "fixture"));
  } finally { store.close(); }
}

/** Everything a refused or read-only command leaves alone. */
function observed(f: Installation) {
  const database = new Database(f.database, { readonly: true, fileMustExist: true });
  let projects: unknown[];
  try { projects = database.prepare("SELECT * FROM knowledge_projects ORDER BY rowid").all(); } finally { database.close(); }
  const plan = upgradePlanPath(f.database);
  return { projects, database: createHash("sha256").update(readFileSync(f.database)).digest("hex"),
    witness: readFileSync(join(securityFenceRoot(f.database), "witness.json"), "utf8"),
    plan: existsSync(plan) ? readFileSync(plan, "utf8") : null, backups: existsSync(f.backups) ? readdirSync(f.backups) : null };
}

interface Page {
  state: string; schemaVersion: number; preflight: string; totalProjects: number; listingLimitExceeded: boolean; offset: number; nextOffset: number | null;
  projectIds: { count: number; truncated: boolean; projects: { id: string | null; status: string }[] };
}
/** The one JSON document of a command, which must reach a terminal with no active character from a stored ID. */
function parsed<T>(text: string): T {
  expect(RAW_CONTROL.test(text), "The output carries a raw control character.").toBe(false);
  return JSON.parse(text) as T;
}

describe("Knowledge project IDs outside the grammar, on an offline schema-49 installation", () => {
  it("blocks the upgrade, lists every invalid ID page by page and changes nothing", async () => {
    const f = installation();
    const hostile = ["nul\u0000suffix", "line\nbreak", "\u001b[31mred", "del\u007f", "c1\u009b31m", "separator\u2028", "bidi\u202e", "with/slash"];
    const invalid: Entry[] = [...hostile, ...Array.from({ length: 95 }, (_, index) => `has space ${String(index).padStart(3, "0")}`)]
      .map((id, index) => [id, index % 2 ? "archived" : "active"]);
    seed(f, [["valid.active", "active"], ["valid-archived", "archived"]], true);

    // A plan made while every ID conformed: its hash must not carry the upgrade past IDs stored afterwards.
    const clean = await run(f, ["upgrade", "inspect"]);
    expect(clean.code, clean.stderr).toBe(0);
    const { planHash } = parsed<{ planHash: string }>(clean.stdout);
    expect(planHash).toMatch(/^[0-9a-f]{64}$/);
    seed(f, invalid);
    const before = observed(f);
    expect(before).toMatchObject({ plan: expect.any(String), backups: null });

    const inspected = await run(f, ["upgrade", "inspect"]);
    expect(inspected.code, inspected.stderr).toBe(0);
    const upgrade = parsed<Record<string, unknown>>(inspected.stdout);
    expect(upgrade).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, nextStep: "project-ids inspect", projectIds: { count: invalid.length, truncated: true } });
    for (const absent of ["plan", "planHash", "decisions", "acts", "review"]) expect(upgrade).not.toHaveProperty(absent);
    expect(observed(f)).toEqual(before);

    const first = await run(f, ["project-ids", "inspect"]);
    expect(first.code, first.stderr).toBe(0);
    const page = parsed<Page>(first.stdout);
    expect(page).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, preflight: expect.stringMatching(/^[0-9a-f]{64}$/),
      totalProjects: invalid.length + 2, listingLimitExceeded: false, offset: 0, nextOffset: 100, projectIds: { count: invalid.length, truncated: true } });
    expect(page.projectIds.projects).toHaveLength(100);
    const second = await run(f, ["project-ids", "inspect", "--offset", "100", "--expect", page.preflight]);
    expect(second.code, second.stderr).toBe(0);
    const rest = parsed<Page>(second.stdout);
    expect(rest).toMatchObject({ preflight: page.preflight, totalProjects: invalid.length + 2, offset: 100, nextOffset: null, projectIds: { count: invalid.length } });
    // Exactly the stored IDs, active and archived, in byte order across the page boundary; nothing shortened or replaced.
    const expected = [...invalid].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([id, status]) => ({ id, status }));
    expect([...page.projectIds.projects, ...rest.projectIds.projects]).toEqual(expected);
    expect(observed(f)).toEqual(before);

    const applied = await run(f, ["upgrade", "apply", "--expect", planHash, "--backup-dir", f.backups]);
    expect(applied).toMatchObject({ code: 1, stdout: "" });
    expect(parsed(applied.stderr)).toMatchObject({ code: "upgrade_project_ids_invalid", state: "upgrade_needed", nextStep: "project-ids inspect" });
    // No backup, no plan change, no witness change and no project renamed or removed.
    expect(observed(f)).toEqual(before);
  }, 90_000);
});

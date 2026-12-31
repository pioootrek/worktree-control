// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createFencedDatabase } from "../server/infrastructure/sqlite/fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "../server/infrastructure/sqlite/migration-registry";
import { UpgradeError } from "../server/infrastructure/sqlite/upgrade-contract";
import { resolveAppPaths, type AppPaths } from "../server/paths";
import { unmanagedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";

/*
 * A database whose recorded migration history this release does not recognise,
 * through the registered CLI. The commands translate an opening's failure in
 * different places, and each generic translation names a command that is refused
 * the same way (`upgrade inspect`, `auth fence inspect`). Every one must print
 * the one fixed diagnosis instead, without what the history holds, and leave
 * every file as it was. `schema-freeze-refusal.test.ts` covers the openings.
 */
const exec = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const HASH = "a".repeat(64);
/** The recorded checksum of step 50 before the transition was frozen. Nothing in the product knows it. */
const UNFROZEN_CHECKSUM = "d720c5eef040ff328401426cc18fefb560a6be7460cc355a789f169d5d07315c";
const PLANTED = { name: "planted\u001b[31m-name /etc/planted", checksum: "planted-checksum" };
const BODY = { code: "upgrade_history_unrecognized", error: new UpgradeError("upgrade_history_unrecognized", "none").message, nextStep: "none" };

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

interface Installation { root: string; paths: AppPaths }
/** A stopped, trusted, current installation, with the files some commands read before they open it. */
function installation(): Installation {
  const root = mkdtempSync(join(tmpdir(), "cli-schema-history-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  for (const directory of ["home", "web"]) mkdirSync(join(root, directory));
  writeFileSync(join(root, "mapping.json"), JSON.stringify({ format: 1, projects: [{ from: "has space", to: "has-space" }] }), { mode: 0o600 });
  writeFileSync(join(root, "import.json"), "{}");
  createFencedDatabase(paths.databasePath, SUPPORTED_SCHEMA_VERSION);
  return { root, paths };
}
interface Step { name: string; checksum: string }
/** Replaces the record of one step and returns the one it had. */
function record({ paths }: Installation, version: number, { name, checksum }: Partial<Step>): Step {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try {
    const before = database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=?").get(version) as Step;
    expect(database.prepare("UPDATE schema_migrations SET name=?,checksum=? WHERE version=?").run(name ?? before.name, checksum ?? before.checksum, version).changes).toBe(1);
    return before;
  } finally { database.close(); }
}
/** Every file with its digest, except what locking and a read-only opening may create: lock files, shared memory and an empty WAL. */
function files({ root }: Installation): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!/(?:-shm|\.lock)$/.test(path) && !(path.endsWith("-wal") && statSync(path).size === 0)) found[relative(root, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  };
  walk(root);
  return found;
}
/** Runs the CLI entry with an environment that points every default directory into the root. */
async function cli({ root, paths }: Installation, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const home = join(root, "home");
  const environment: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: home,
    XDG_DATA_HOME: join(home, ".local", "share"), XDG_STATE_HOME: join(home, ".local", "state"), XDG_CONFIG_HOME: join(home, ".config") };
  try {
    const { stdout, stderr } = await exec(process.execPath, ["--import", "tsx", join(repositoryRoot, "src/cli/index.ts"), ...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
      { cwd: repositoryRoot, env: environment, encoding: "utf8", timeout: 30_000 });
    return { code: 0, stdout, stderr };
  } catch (error) { const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string }; return { code, stdout, stderr }; }
}
/** What no output may hold: the recorded values, a host path of the installation, an internal class or a stack. */
function expectRedacted(name: string, f: Installation, output: string): void {
  for (const text of [UNFROZEN_CHECKSUM, "planted", "\u001b", f.root, "SchemaHistoryMismatchError", "schema-inspection"]) expect(output, `${name}: ${JSON.stringify(text)}`).not.toContain(text);
}

type Command = readonly [name: string, args: (root: string) => string[]];
/** One command for each translation between an opening and the terminal. */
const TRANSLATIONS: readonly Command[] = [
  ["upgrade inspect", () => ["upgrade", "inspect"]],
  ["auth fence inspect", () => ["auth", "fence", "inspect"]],
  ["auth status", () => ["auth", "status"]],
  ["auth provider status", () => ["auth", "provider", "status"]],
  ["projects list", () => ["projects", "list"]],
  ["projects create", () => ["projects", "create", "--name", "History"]],
  ["remote-verification inspect", () => ["remote-verification", "inspect"]],
  ["start", root => ["start", "--host", "127.0.0.1", "--no-mcp", "--no-open", "--web-root", join(root, "web")]],
];
/** The other offline commands of the same families. */
const MAINTENANCE: readonly Command[] = [
  ["upgrade apply", root => ["upgrade", "apply", "--expect", HASH, "--backup-dir", join(root, "backups")]],
  ["project-ids inspect", () => ["project-ids", "inspect"]],
  ["project-ids inspect --mapping", root => ["project-ids", "inspect", "--mapping", join(root, "mapping.json")]],
  ["project-ids apply", root => ["project-ids", "apply", "--expect", HASH, "--backup-dir", join(root, "backups")]],
  ["project-ids imports", () => ["project-ids", "imports"]],
  ["auth fence establish", root => ["auth", "fence", "establish", "--expect", HASH, "--backup-dir", join(root, "backups")]],
  ["auth fence resume", () => ["auth", "fence", "resume", "--expect", HASH, "--mode", "token"]],
  ["doctor", () => ["doctor"]],
  ["config mcp", () => ["config", "mcp"]],
  ["knowledge execute-import", root => ["knowledge", "execute-import", "--plan-file", join(root, "import.json"), "--target-id", "target", "--target-name", "Target"]],
];
async function expectDiagnosed(f: Installation, commands: readonly Command[]): Promise<void> {
  const before = files(f);
  // One process at a time: each loads the whole CLI.
  for (const [name, args] of commands) {
    const { code, stdout, stderr } = await cli(f, args(f.root));
    expect({ code, stdout }, `${name}: ${stderr}`).toEqual({ code: 1, stdout: "" });
    expect(JSON.parse(stderr.trim().split("\n").at(-1) ?? ""), name).toEqual(BODY);
    expectRedacted(name, f, stderr);
    expect(files(f), name).toEqual(before);
    expect(existsSync(f.paths.controllerLockPath), name).toBe(false);
  }
}

describe("a database with an unrecognised migration history through the CLI entry", () => {
  it("has one fixed diagnosis that advises neither a retry nor giving the data up", () => {
    expect(BODY.error).toMatch(/^upgrade_history_unrecognized: [ -~]+ Next step: none\.$/);
    expect(BODY.error).toContain("The database was not changed");
    expect(BODY.error).toContain("Keep the database, its witness and backups");
    expect(BODY.error).not.toMatch(/upgrade inspect|auth fence|disposab|delet|remov|discard|tamper|corrupt/i);
  });

  it("is diagnosed by every command for the checksum of step 50 from before the freeze, and only for that", async () => {
    const f = installation(), released = record(f, 50, { checksum: UNFROZEN_CHECKSUM });
    expect(released.checksum).not.toBe(UNFROZEN_CHECKSUM);
    await expectDiagnosed(f, [...TRANSLATIONS, ...MAINTENANCE]);

    // The control: with its own checksum back, the same file is current.
    record(f, 50, released);
    const { code, stdout, stderr } = await cli(f, ["upgrade", "inspect"]);
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ state: "current", nextStep: "none", schemaVersion: SUPPORTED_SCHEMA_VERSION });
  }, 180_000);

  it("is diagnosed the same for a foreign name and checksum of a released step, which no output repeats", async () => {
    const f = installation();
    record(f, 40, PLANTED);
    await expectDiagnosed(f, TRANSLATIONS);
  }, 120_000);

  it("stops an offline backup without a copy or any recorded value", async () => {
    const f = installation();
    record(f, 50, PLANTED);
    const before = files(f), { code, stdout, stderr } = await cli(f, ["backup", "create", join(f.root, "copy")]);
    // Backups answer with their own fixed codes, so only what the refusal must not do is stated here.
    expect({ code, stdout }, stderr).toEqual({ code: 1, stdout: "" });
    expectRedacted("backup create", f, stderr);
    expect(files(f)).toEqual(before);
    expect(existsSync(join(f.root, "copy"))).toBe(false);
  }, 60_000);
});

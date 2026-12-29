import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths, type AppPaths } from "../server/paths";
import { unmanagedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { createFencedAt49, createFencedDatabase, openStoreAt } from "../server/infrastructure/sqlite/fixtures/released-schema";
import { SecurityFence, SecurityFenceBackupError, SecurityFenceError } from "../server/infrastructure/sqlite/security-fence";
import { boundedFindings, OWNER_CONTINUITY_OPENING_GUIDANCE, UpgradeError, UpgradeOwnerContinuityOpeningError } from "../server/infrastructure/sqlite/upgrade-contract";
import { OwnerContinuityInvariantError } from "../server/infrastructure/sqlite/database-validation";
import { rehearsalRoot } from "../server/infrastructure/sqlite/maintenance-scratch";
import { ProviderAdminError } from "../server/modules/authentication";
import * as composition from "../server/bootstrap/upgrade-maintenance";
import { upgradePlanPath } from "../server/infrastructure/sqlite/upgrade-plan";
import { parseProjectIdsArguments, parseUpgradeArguments, runProjectIdsCommand, runUpgradeCommand, terminalSafeJson, UPGRADE_DECISIONS_FILE_BYTES, UPGRADE_FAILED, UPGRADE_OWNER_CONTINUITY_OPENING_FAILED, upgradeErrorBody } from "./upgrade";

// Spyable `node:fs`, for the descriptor open of the decisions reader.
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));
// The real composition, observed: each test sees the parsed values it was called with.
vi.mock("../server/bootstrap/upgrade-maintenance", async original => {
  const actual = await original<typeof import("../server/bootstrap/upgrade-maintenance")>();
  return { ...actual, inspectUpgrade: vi.fn(actual.inspectUpgrade), applyUpgrade: vi.fn(actual.applyUpgrade), inspectUpgradeProjectIds: vi.fn(actual.inspectUpgradeProjectIds),
    inspectProjectIdRepair: vi.fn(actual.inspectProjectIdRepair), applyProjectIdRepair: vi.fn(actual.applyProjectIdRepair), inspectProjectIdImports: vi.fn(actual.inspectProjectIdImports) };
});
const inspectUpgrade = vi.mocked(composition.inspectUpgrade), applyUpgrade = vi.mocked(composition.applyUpgrade);
const inspectUpgradeProjectIds = vi.mocked(composition.inspectUpgradeProjectIds);
/** Everything `project-ids` can reach. */
const projectIdEntries = [inspectUpgradeProjectIds, vi.mocked(composition.inspectProjectIdRepair), vi.mocked(composition.applyProjectIdRepair), vi.mocked(composition.inspectProjectIdImports)];

const TARGET = 64;
const HASH = "a".repeat(64);
const roots: string[] = [];
beforeEach(() => { inspectUpgrade.mockClear(); applyUpgrade.mockClear(); for (const entry of projectIdEntries) entry.mockClear(); });
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "cli-upgrade-")); roots.push(root); return root; };
/** Paths of a data directory that does not exist: any lock or database access would create something under it. */
const absent = () => { const root = temporary(); return { root, paths: resolveAppPaths(join(root, "data"), join(root, "state")) }; };
const OPTIONS = { applicationVersion: "0.0.0-fixture", target: TARGET };
/** Runs the command and returns the error body it would print (or null) and what it wrote. */
async function run(args: readonly string[], paths: AppPaths) {
  const lines: string[] = [];
  try { await runUpgradeCommand(args, paths, line => lines.push(line), OPTIONS); return { body: null, lines }; } catch (error) { return { body: upgradeErrorBody(error), lines, error }; }
}
/** As {@link run}, for `project-ids`. */
async function runIds(args: readonly string[], paths: AppPaths) {
  const lines: string[] = [];
  try { await runProjectIdsCommand(args, paths, line => lines.push(line), OPTIONS); return { body: null, lines }; } catch (error) { return { body: upgradeErrorBody(error), lines, error }; }
}
type SeededProject = readonly [id: string, status: "active" | "archived"];
/** Stores Knowledge projects under exactly these IDs in a trusted installation at `schema`, through the product's own store. */
function seedProjects(paths: AppPaths, projects: readonly SeededProject[], schema = 49): void {
  const store = openStoreAt(paths.databasePath, schema), at = "2025-03-01T10:00:00.000Z";
  try {
    for (const [index, [id, status]] of projects.entries()) store.saveKnowledgeProject({ id, name: `Fixture ${index}`, status, revision: 1, createdAt: at, updatedAt: at }, "fixture");
  } finally { store.close(); }
}
/** The report's entries of these IDs: ascending bytes of the stored ID. */
const listed = (projects: readonly SeededProject[]) => [...projects].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([id, status]) => ({ id, status }));
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
/** The bytes an inspection must leave alone: the database, its security witness and any plan. */
const image = (paths: AppPaths) => {
  const database = canonical(paths);
  return [database, join(`${database}.security`, "witness.json"), upgradePlanPath(database)].map(file => existsSync(file) ? readFileSync(file).toString("base64") : null);
};
/** Only the indentation's line feeds are raw: no other control character, no DEL or C1, no line or bidirectional control. */
const expectInert = (text: string) => expect(text.replace(/\n/g, "")).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
const OUTSIDE: readonly SeededProject[] = [
  ["has space", "active"], ["with/slash", "archived"], [".leading-dot", "active"], ["-leading-hyphen", "archived"], [`${"x".repeat(159)}!`, "active"],
  ["line\nbreak", "archived"], ["\u001b[31mred", "active"], ['quo"te', "archived"], ["c1\u009bsequence", "active"], ["rtl\u202eid", "archived"], ["sep\u2028arator", "active"], ["valid\u0000suffix", "active"],
];
const INVALID_IDS = { code: "upgrade_invalid_input", error: expect.stringMatching(/^upgrade_invalid_input: .* Next step: project-ids inspect\.$/), nextStep: "project-ids inspect" };
const INVALID = { code: "upgrade_invalid_input", error: "upgrade_invalid_input: The upgrade command is invalid. Next step: upgrade inspect.", nextStep: "upgrade inspect" };

describe("upgrade CLI runner: arguments", () => {
  it.each([
    [["upgrade", "inspect"], { action: "inspect" }],
    [["upgrade", "inspect", "--decisions", "decisions.json"], { action: "inspect", decisions: resolve("decisions.json") }],
    [["upgrade", "inspect", "--data-dir", "/data", "--state-dir", "/state"], { action: "inspect" }],
    [["upgrade", "apply", "--expect", HASH, "--backup-dir", "backups"], { action: "apply", expect: HASH, backupDirectory: resolve("backups") }],
    [["upgrade", "apply", "--backup-dir", "/b", "--data-dir", "/data", "--expect", HASH], { action: "apply", expect: HASH, backupDirectory: "/b" }],
  ] as const)("parses %j", (args, expected) => {
    expect(parseUpgradeArguments(args)).toEqual(expected);
  });

  it.each([
    ["no action", ["upgrade"]],
    ["an unknown action", ["upgrade", "status"]],
    ["another command", ["auth", "inspect"]],
    ["an extra positional", ["upgrade", "inspect", "now"]],
    ["an extra positional after apply", ["upgrade", "apply", "--expect", HASH, "--backup-dir", "/b", "again"]],
    ["an unknown flag", ["upgrade", "inspect", "--force"]],
    ["a flag with an inline value", ["upgrade", "apply", `--expect=${HASH}`, "--backup-dir", "/b"]],
    ["a short flag", ["upgrade", "inspect", "-d", "x"]],
    ["a repeated flag", ["upgrade", "apply", "--expect", HASH, "--expect", HASH, "--backup-dir", "/b"]],
    ["a repeated data directory", ["upgrade", "inspect", "--data-dir", "/a", "--data-dir", "/b"]],
    ["a missing value", ["upgrade", "inspect", "--decisions"]],
    ["a flag as value", ["upgrade", "apply", "--expect", "--backup-dir", "/b"]],
    ["an empty value", ["upgrade", "inspect", "--decisions", ""]],
    ["a blank decisions file", ["upgrade", "inspect", "--decisions", "  "]],
    ["a NUL in a value", ["upgrade", "apply", "--expect", HASH, "--backup-dir", "/b\0c"]],
    ["a short hash", ["upgrade", "apply", "--expect", "a".repeat(63), "--backup-dir", "/b"]],
    ["an upper-case hash", ["upgrade", "apply", "--expect", "A".repeat(64), "--backup-dir", "/b"]],
    ["apply without --expect", ["upgrade", "apply", "--backup-dir", "/b"]],
    ["apply without --backup-dir", ["upgrade", "apply", "--expect", HASH]],
    ["a blank backup directory", ["upgrade", "apply", "--expect", HASH, "--backup-dir", " "]],
    ["apply with --decisions", ["upgrade", "apply", "--expect", HASH, "--backup-dir", "/b", "--decisions", "d.json"]],
    ["inspect with --expect", ["upgrade", "inspect", "--expect", HASH]],
    ["inspect with --backup-dir", ["upgrade", "inspect", "--backup-dir", "/b"]],
  ] as const)("refuses %s as upgrade_invalid_input before any lock or database access", async (_name, args) => {
    const { root, paths } = absent();
    const { body, lines } = await run(args, paths);
    expect(body).toEqual(INVALID);
    expect(lines).toEqual([]);
    expect(inspectUpgrade).not.toHaveBeenCalled();
    expect(applyUpgrade).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("upgrade CLI runner: decisions file", () => {
  const DECISIONS = { isolate: { registrations: [], remoteIdentities: [] } };

  it("reads a regular JSON file (a hard link too) and passes its value and the target to inspect", async () => {
    const { paths } = absent(), root = temporary(), file = join(root, "decisions.json"), link = join(root, "linked.json");
    writeFileSync(file, JSON.stringify(DECISIONS)); linkSync(file, link);
    for (const name of [file, link]) {
      inspectUpgrade.mockClear();
      inspectUpgrade.mockReturnValueOnce({ state: "pre_fence", nextStep: "auth fence establish", schemaVersion: 40, target: TARGET, preflight: HASH, marker: "absent", appliedPlan: null });
      const { body, lines } = await run(["upgrade", "inspect", "--decisions", name], paths);
      expect(body).toBeNull();
      expect(inspectUpgrade).toHaveBeenCalledWith(paths, DECISIONS, TARGET);
      expect(JSON.parse(lines.join("\n"))).toEqual({ state: "pre_fence", nextStep: "auth fence establish", schemaVersion: 40, target: TARGET, preflight: HASH, marker: "absent", appliedPlan: null });
    }
  });

  it.each([
    ["missing", (root: string) => join(root, "missing.json")],
    ["a directory", (root: string) => { const path = join(root, "directory.json"); mkdirSync(path); return path; }],
    ["a symbolic link to a valid file", (root: string) => { const path = join(root, "valid.json"); writeFileSync(path, "{}"); symlinkSync(path, join(root, "link.json")); return join(root, "link.json"); }],
    ["larger than the limit", (root: string) => { const path = join(root, "large.json"); writeFileSync(path, "{}"); truncateSync(path, UPGRADE_DECISIONS_FILE_BYTES + 1); return path; }],
    ["not JSON", (root: string) => { const path = join(root, "text.json"); writeFileSync(path, "links: []"); return path; }],
    ["JSON with a duplicate key", (root: string) => { const path = join(root, "duplicate.json"); writeFileSync(path, '{"links":[],"links":[]}'); return path; }],
    // The invalid byte sits inside a JSON string: decoded permissively it would be valid JSON, so only strict decoding refuses it.
    ["not UTF-8", (root: string) => { const path = join(root, "binary.json"); writeFileSync(path, Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from('"}')])); return path; }],
    ["a FIFO", (root: string) => { const path = join(root, "fifo.json"); execFileSync("mkfifo", [path]); return path; }],
  ] as const)("refuses a decisions file that is %s, naming neither the file nor its content, before any lock", async (_name, make) => {
    const { root, paths } = absent();
    const file = make(temporary());
    const { body, lines } = await run(["upgrade", "inspect", "--decisions", file], paths);
    expect(body).toEqual(INVALID);
    expect(lines).toEqual([]);
    expect(inspectUpgrade).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a regular file replaced by a FIFO between the lstat check and the open, without blocking", async () => {
    const { root, paths } = absent(), file = join(temporary(), "decisions.json");
    writeFileSync(file, JSON.stringify(DECISIONS));
    const open = fs.openSync, opens: number[] = [];
    let fifoOpened = false;
    const spy = vi.spyOn(fs, "openSync").mockImplementation(((path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
      if (path !== file) return open(path, flags, mode);
      // The lstat check has passed on the regular file; now another process swaps in a FIFO.
      opens.push(flags as number);
      rmSync(file); execFileSync("mkfifo", [file]);
      // Without O_NONBLOCK this open would wait for a writer: refuse instead, so a regression fails the assertion below and never leaves a blocked open.
      if (typeof flags !== "number" || !(flags & fs.constants.O_NONBLOCK)) throw new Error("blocking open of a FIFO");
      const fd = open(path, flags, mode); fifoOpened = true; return fd;
    }) as typeof fs.openSync);
    try {
      const { body, lines } = await run(["upgrade", "inspect", "--decisions", file], paths);
      expect(opens).toHaveLength(1);
      expect(opens[0]! & fs.constants.O_NONBLOCK).not.toBe(0);
      expect(fifoOpened).toBe(true);
      expect(body).toEqual(INVALID);
      expect(lines).toEqual([]);
      expect(inspectUpgrade).not.toHaveBeenCalled();
      expect(readdirSync(root)).toEqual([]);
    } finally { spy.mockRestore(); }
  }, 5_000);

  it("accepts a file at the limit by size; the act domains then judge its content", async () => {
    const { paths } = absent(), file = join(temporary(), "padded.json");
    writeFileSync(file, `{}${" ".repeat(UPGRADE_DECISIONS_FILE_BYTES - 2)}`);
    inspectUpgrade.mockImplementationOnce(() => { throw new UpgradeError("upgrade_owner_running", "stop the controller"); });
    expect((await run(["upgrade", "inspect", "--decisions", file], paths)).body).toMatchObject({ code: "upgrade_owner_running" });
    expect(inspectUpgrade).toHaveBeenCalledWith(paths, {}, TARGET);
  });
});

describe("upgrade CLI runner: through the composition", () => {
  it("inspects without printing the raw plan, then applies with the backup directory and prints the result", async () => {
    const paths = resolveAppPaths(join(temporary(), "data")), backups = join(temporary(), "operator-backups");
    createFencedAt49(paths.databasePath);
    const inspected = await run(["upgrade", "inspect"], paths);
    expect(inspected.body).toBeNull();
    const output = JSON.parse(inspected.lines.join("\n"));
    expect(Object.keys(output).sort()).toEqual(["acts", "appliedPlan", "decisions", "marker", "nextStep", "planHash", "preflight", "projectIds", "review", "schemaVersion", "state", "target"]);
    expect(output).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, target: TARGET, planHash: expect.stringMatching(/^[0-9a-f]{64}$/), acts: expect.any(Array) });
    // The plan stays in its file: none of its own fields is printed.
    const plan = inspectUpgrade.mock.results[0]!.value.plan as Record<string, unknown>;
    expect((plan.steps as { version: number }[]).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]);
    expect(output.plan).toBeUndefined();
    for (const field of ["binding", "installation"]) expect(inspected.lines.join("\n")).not.toContain(plan[field] as string);
    for (const key of ["binding", "installation", "steps"]) expect(inspected.lines.join("\n")).not.toContain(`"${key}"`);
    const applied = await run(["upgrade", "apply", "--expect", output.planHash, "--backup-dir", backups, "--data-dir", paths.dataDirectory], paths);
    expect(applied.body).toBeNull();
    expect(applyUpgrade).toHaveBeenCalledWith(paths, { expect: output.planHash }, { directory: backups, applicationVersion: "0.0.0-fixture" }, TARGET);
    expect(JSON.parse(applied.lines.join("\n"))).toMatchObject({ state: "current", alreadyApplied: false, planHash: output.planHash, backup: expect.stringContaining(join(backups, "pre-upgrade-v49-")) });
  }, 30_000);

  it("converts a legacy installation only with the decision in the file, and prints what follows without the dormant token", async () => {
    const root = temporary(), paths = resolveAppPaths(join(root, "data"), join(root, "state")), file = join(root, "decisions.json"), backups = join(root, "backups");
    createFencedAt49(paths.databasePath);
    const id = randomUUID(), verifier = "7".repeat(64);
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try {
      database.prepare("UPDATE controller_settings SET value_json=? WHERE key='authentication'")
        .run(JSON.stringify({ mode: "legacy", token: { id, prefix: `wsi_${id}`, verifierHash: verifier, createdAt: "2026-11-09T12:00:00.000Z" }, generation: 1 }));
      SecurityFence.attach(realpathSync(paths.databasePath), database, true);
    } finally { database.close(); }

    const missing = await run(["upgrade", "inspect"], paths);
    expect(missing).toMatchObject({ lines: [], body: { code: "upgrade_legacy_confirmation_required", nextStep: "upgrade inspect", error: expect.stringContaining("upgrade inspect --decisions FILE") } });
    // The file is read strictly: a repeated key is no confirmation.
    writeFileSync(file, '{"convertLegacyTo":"open","convertLegacyTo":"token"}', { mode: 0o600 });
    expect((await run(["upgrade", "inspect", "--decisions", file], paths)).body).toEqual(INVALID);
    writeFileSync(file, '{"convertLegacyTo":"token"}', { mode: 0o600 });
    const inspected = await run(["upgrade", "inspect", "--decisions", file], paths);
    expect(inspected.body).toBeNull();
    const output = JSON.parse(inspected.lines.join("\n"));
    expect(output).toMatchObject({ decisions: { authentication: { convertLegacyTo: "token" } }, review: { authentication: { policy: "convert", generation: 1, clearsToken: true } },
      acts: expect.arrayContaining([expect.stringContaining("worktree-control auth token generate")]) });
    const applied = await run(["upgrade", "apply", "--expect", output.planHash, "--backup-dir", backups], paths);
    expect(applied.body).toBeNull();
    expect(JSON.parse(applied.lines.join("\n"))).toMatchObject({ state: "current", schemaVersion: TARGET });
    const printed = [JSON.stringify(missing.body), ...inspected.lines, ...applied.lines].join("\n");
    for (const secret of [id, verifier]) expect(printed).not.toContain(secret);
  }, 30_000);

  it("stops the upgrade at Knowledge project IDs outside the contract grammar: inspect prints them as inert JSON strings without a plan, and apply refuses an earlier plan", async () => {
    const paths = resolveAppPaths(join(temporary(), "data")), backups = join(temporary(), "operator-backups");
    createFencedAt49(paths.databasePath);
    seedProjects(paths, [["plain", "active"]]);
    // A plan written while every ID was valid, then left behind.
    const clean = JSON.parse((await run(["upgrade", "inspect"], paths)).lines.join("\n"));
    expect(clean).toMatchObject({ state: "upgrade_needed", nextStep: "upgrade apply", planHash: expect.stringMatching(/^[0-9a-f]{64}$/), projectIds: { count: 0, projects: [] } });
    seedProjects(paths, OUTSIDE);
    const before = image(paths);
    expect(before.every(content => content !== null)).toBe(true);
    const inspected = await run(["upgrade", "inspect"], paths);
    expect(inspected.body).toBeNull();
    const text = inspected.lines.join("\n"), output = JSON.parse(text);
    expectInert(text);
    expect(text).toContain("\\u001b[31mred");
    // Neither a hash to apply nor a proposal: the next step is the detailed list.
    expect(Object.keys(output).sort()).toEqual(["appliedPlan", "marker", "nextStep", "preflight", "projectIds", "schemaVersion", "state", "target"]);
    expect(output).toMatchObject({ state: "upgrade_needed", nextStep: "project-ids inspect", projectIds: { count: OUTSIDE.length, limit: 100, truncated: false, projects: listed(OUTSIDE), notice: expect.any(String) } });
    for (const [id] of OUTSIDE) expect(output.projectIds.notice).not.toContain(id);
    const applied = await run(["upgrade", "apply", "--expect", clean.planHash, "--backup-dir", backups], paths);
    expect(applied.lines).toEqual([]);
    expect(applied.body).toMatchObject({ code: "upgrade_project_ids_invalid", error: expect.stringContaining("project-ids inspect --mapping FILE"), nextStep: "project-ids inspect", state: "upgrade_needed" });
    expect(applied.body).not.toHaveProperty("committed");
    expectInert(terminalSafeJson(JSON.stringify(applied.body)));
    // No backup, no write, and the earlier plan stays as it was.
    expect(existsSync(backups)).toBe(false);
    expect(image(paths)).toEqual(before);
  }, 60_000);

  it("prints the same IDs of a current database as a diagnostic only", async () => {
    const paths = resolveAppPaths(join(temporary(), "data"));
    createFencedDatabase(paths.databasePath, TARGET);
    seedProjects(paths, [...OUTSIDE, ["plain", "active"]], TARGET);
    const { body, lines } = await run(["upgrade", "inspect"], paths), text = lines.join("\n");
    expect(body).toBeNull();
    expectInert(text);
    expect(JSON.parse(text)).toMatchObject({ state: "current", nextStep: "none", projectIds: { count: OUTSIDE.length, truncated: false, projects: listed(OUTSIDE) } });
    const detailed = await runIds(["project-ids", "inspect"], paths);
    expect(detailed.body).toBeNull();
    expect(JSON.parse(detailed.lines.join("\n"))).toMatchObject({ state: "current", schemaVersion: TARGET, totalProjects: OUTSIDE.length + 1, nextOffset: null, projectIds: { count: OUTSIDE.length, projects: listed(OUTSIDE) } });
  }, 60_000);

  it("terminalSafeJson writes DEL, C1, separators and bidirectional marks as escapes that parse back to the same text", () => {
    const value = { id: "a\u007fb\u009bc\u2028d\u2029e\u202ef\u2066g\u200eh\u061ci", ok: "caf\u00e9 \u0105" };
    const text = terminalSafeJson(JSON.stringify(value, null, 2));
    expect(text).not.toMatch(/[\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/);
    expect(text).toContain("\\u009b");
    expect(JSON.parse(text)).toEqual(value);
  });

  it("prints the error body of a refused apply without the paths involved", async () => {
    const paths = resolveAppPaths(join(temporary(), "data-sentinel")), blocked = join(temporary(), "backup-sentinel");
    createFencedAt49(paths.databasePath);
    writeFileSync(blocked, "a file, not a directory");
    const { planHash } = composition.inspectUpgrade(paths, undefined, TARGET);
    const { body, lines } = await run(["upgrade", "apply", "--expect", planHash!, "--backup-dir", blocked], paths);
    expect(lines).toEqual([]);
    expect(body).toEqual({ code: "upgrade_backup_failed", error: expect.stringMatching(/^upgrade_backup_failed: The pre-upgrade backup could not be written or validated; nothing was changed\. .* Next step: upgrade apply\.$/), nextStep: "upgrade apply", backupCategory: "destination" });
    // What the operator can check: room, the directory's mode, and what an interrupted attempt leaves.
    for (const guidance of ["free space", "mode 0700", ".partial-"]) expect(body!.error).toContain(guidance);
    expect(JSON.stringify(body)).not.toMatch(/sentinel|\/tmp|cli-upgrade-/);
  }, 30_000);

  it("prints a refused rehearsal as its category and the kept backup's name, without paths or entries, and applies once the operator resolved it", async () => {
    const paths = resolveAppPaths(join(temporary(), "data-sentinel")), backups = join(temporary(), "backup-sentinel");
    createFencedAt49(paths.databasePath);
    const { planHash } = composition.inspectUpgrade(paths, undefined, TARGET), scratch = rehearsalRoot(join(realpathSync(paths.dataDirectory), "state.sqlite3"));
    // A directory of someone else's at the rehearsal's pathname: a refusal without any injected fault.
    mkdirSync(scratch, { mode: 0o700 }); writeFileSync(join(scratch, "entry-sentinel"), "content-sentinel", { mode: 0o600 });
    const args = ["upgrade", "apply", "--expect", planHash!, "--backup-dir", backups], { body, lines } = await run(args, paths);
    expect(lines).toEqual([]);
    const kept = readdirSync(backups);
    expect(kept).toEqual([expect.stringMatching(/^pre-upgrade-v49-[0-9a-f-]{36}$/)]);
    // Nothing committed, so no such flag; the state says that an upgrade is still what the database needs.
    expect(body).toEqual({ code: "upgrade_rehearsal_failed", error: expect.stringMatching(/^upgrade_rehearsal_failed: .* Next step: upgrade inspect\.$/), nextStep: "upgrade inspect", state: "upgrade_needed",
      details: { findings: [{ table: "rehearsal", id: "storage", problem: expect.stringContaining(".rehearsal") }, { table: "backup", id: kept[0], problem: expect.any(String) }], count: 2, truncated: false } });
    expect(JSON.stringify(body)).not.toMatch(/sentinel|\/tmp|cli-upgrade-/);
    expect(readdirSync(scratch)).toEqual(["entry-sentinel"]);
    // Inspecting, as the body says, gives the same plan; the operator moves the directory away.
    const inspected = await run(["upgrade", "inspect"], paths);
    expect(JSON.parse(inspected.lines.join("\n"))).toMatchObject({ state: "upgrade_needed", planHash });
    rmSync(scratch, { recursive: true });
    const applied = await run(args, paths);
    expect(applied.body).toBeNull();
    expect(JSON.parse(applied.lines.join("\n"))).toMatchObject({ state: "current", alreadyApplied: false, planHash });
  }, 60_000);

  it("runs at the supported target by default; without a database it refuses with the generic body and creates none", async () => {
    const { paths } = absent(), lines: string[] = [];
    let body: unknown;
    try { await runUpgradeCommand(["upgrade", "inspect"], paths, line => lines.push(line), { applicationVersion: "0.0.0-fixture" }); } catch (error) { body = upgradeErrorBody(error); }
    expect(body).toEqual(UPGRADE_FAILED);
    expect(lines).toEqual([]);
    expect(inspectUpgrade).toHaveBeenCalledWith(paths, undefined, undefined);
    // Taking ownership creates the private directories and releases the lock; no database is created.
    expect(existsSync(paths.databasePath)).toBe(false);
    expect(existsSync(paths.controllerLockPath)).toBe(false);
  });
});

describe("project-ids CLI runner: arguments", () => {
  it.each([
    [["project-ids", "inspect"], { action: "inspect", page: {} }],
    [["project-ids", "inspect", "--data-dir", "/data", "--state-dir", "/state"], { action: "inspect", page: {} }],
    [["project-ids", "inspect", "--offset", "100", "--expect", HASH], { action: "inspect", page: { offset: 100, expect: HASH } }],
    [["project-ids", "--expect", HASH, "--data-dir", "/data", "--offset", "1", "inspect"], { action: "inspect", page: { offset: 1, expect: HASH } }],
    [["project-ids", "inspect", "--offset", String(Number.MAX_SAFE_INTEGER), "--expect", HASH], { action: "inspect", page: { offset: Number.MAX_SAFE_INTEGER, expect: HASH } }],
    [["project-ids", "inspect", "--mapping", "mapping.json", "--data-dir", "/data"], { action: "inspect", mapping: resolve("mapping.json") }],
    [["project-ids", "apply", "--expect", HASH, "--backup-dir", "backups"], { action: "apply", expect: HASH, backupDirectory: resolve("backups") }],
    [["project-ids", "--backup-dir", "/b", "--state-dir", "/state", "apply", "--expect", HASH], { action: "apply", expect: HASH, backupDirectory: "/b" }],
    [["project-ids", "imports"], { action: "imports", page: {} }],
    [["project-ids", "imports", "--expect", HASH, "--offset", "100", "--state-dir", "/state"], { action: "imports", page: { offset: 100, expect: HASH } }],
  ] as const)("parses %j", (args, expected) => {
    expect(parseProjectIdsArguments(args)).toEqual(expected);
  });

  const page = (offset: string, preflight = HASH, action = "inspect") => ["project-ids", action, "--offset", offset, "--expect", preflight];
  const apply = (...flags: string[]) => ["project-ids", "apply", ...flags];
  it.each([
    ["no action", ["project-ids"]],
    ["an unknown action", ["project-ids", "repair"]],
    ["another command", ["upgrade", "inspect"]],
    ["an extra positional", ["project-ids", "inspect", "bad id"]],
    ["an unknown flag", ["project-ids", "inspect", "--force"]],
    ["a flag of upgrade inspect", ["project-ids", "inspect", "--decisions", "d.json"]],
    ["a flag of upgrade apply", ["project-ids", "inspect", "--backup-dir", "/b"]],
    ["a limit", ["project-ids", "inspect", "--limit", "10"]],
    ["an inline value", ["project-ids", "inspect", "--offset=100", "--expect", HASH]],
    ["an offset without a preflight", ["project-ids", "inspect", "--offset", "100"]],
    ["a preflight without an offset", ["project-ids", "inspect", "--expect", HASH]],
    ["a repeated offset", [...page("100"), "--offset", "200"]],
    ["a repeated preflight", [...page("100"), "--expect", HASH]],
    ["a repeated data directory", ["project-ids", "inspect", "--data-dir", "/a", "--data-dir", "/b"]],
    ["a repeated state directory", ["project-ids", "inspect", "--state-dir", "/a", "--state-dir", "/b"]],
    ["a missing value", ["project-ids", "inspect", "--expect", HASH, "--offset"]],
    ["a flag as value", ["project-ids", "inspect", "--offset", "--expect", HASH]],
    ["an empty data directory", ["project-ids", "inspect", "--data-dir", ""]],
    ["offset zero", page("0")], ["a negative offset", page("-1")], ["a signed offset", page("+1")], ["a leading zero", page("0100")],
    ["a fraction", page("1.5")], ["an exponent", page("1e2")], ["a hexadecimal offset", page("0x64")], ["a padded offset", page(" 100")], ["a trailing newline", page("100\n")],
    ["an offset beyond the safe integers", page("9007199254740993")], ["an offset that is not a number", page("next")],
    ["a short preflight", page("100", "a".repeat(63))], ["an upper-case preflight", page("100", "A".repeat(64))], ["a preflight with a newline", page("100", `${HASH}\n`)],
    ["a mapping with a page", [...page("100"), "--mapping", "/m.json"]],
    ["a mapping with a hash", ["project-ids", "inspect", "--mapping", "/m.json", "--expect", HASH]],
    ["a mapping with an offset", ["project-ids", "inspect", "--mapping", "/m.json", "--offset", "100"]],
    ["a repeated mapping", ["project-ids", "inspect", "--mapping", "/m.json", "--mapping", "/n.json"]],
    ["a mapping without a file", ["project-ids", "inspect", "--mapping"]], ["a blank mapping file", ["project-ids", "inspect", "--mapping", "  "]],
    ["a NUL in the mapping file", ["project-ids", "inspect", "--mapping", "/m\0.json"]],
    ["apply without flags", apply()], ["apply without a hash", apply("--backup-dir", "/b")], ["apply without a backup directory", apply("--expect", HASH)],
    ["apply with a short hash", apply("--expect", "a".repeat(63), "--backup-dir", "/b")], ["apply with an upper-case hash", apply("--expect", "A".repeat(64), "--backup-dir", "/b")],
    ["apply with a blank backup directory", apply("--expect", HASH, "--backup-dir", " ")], ["apply with a repeated hash", apply("--expect", HASH, "--expect", HASH, "--backup-dir", "/b")],
    ["apply with a mapping", apply("--expect", HASH, "--backup-dir", "/b", "--mapping", "/m.json")], ["apply with an offset", apply("--expect", HASH, "--backup-dir", "/b", "--offset", "100")],
    ["apply with an unknown flag", apply("--expect", HASH, "--backup-dir", "/b", "--force")], ["apply with a project ID", [...apply("--expect", HASH, "--backup-dir", "/b"), "bad id"]],
    ["imports with a mapping", ["project-ids", "imports", "--mapping", "/m.json"]], ["imports with a backup directory", ["project-ids", "imports", "--backup-dir", "/b"]],
    ["imports with an offset only", ["project-ids", "imports", "--offset", "100"]], ["imports with a preflight only", ["project-ids", "imports", "--expect", HASH]],
    ["imports at offset zero", page("0", HASH, "imports")], ["imports with a short preflight", page("100", "a".repeat(63), "imports")], ["imports with a batch ID", ["project-ids", "imports", "hub-import:1"]],
  ] as ReadonlyArray<readonly [string, readonly string[]]>)("refuses %s before any lock or database access", async (_name, args) => {
    const { root, paths } = absent();
    const { body, lines } = await runIds(args, paths);
    expect(body).toEqual(INVALID_IDS);
    expect(lines).toEqual([]);
    for (const entry of projectIdEntries) expect(entry).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });

  it("passes the request and the target, and prints exactly the public fields as inert JSON", async () => {
    const { root, paths } = absent();
    const inspection: composition.ProjectIdInspection = { state: "upgrade_needed", schemaVersion: 49, target: TARGET, preflight: HASH, totalProjects: 1_001, listingLimitExceeded: true, offset: 100, nextOffset: null,
      projectIds: { grammar: "^x$", count: 103, limit: 100, truncated: true, projects: [{ id: null, status: null }, { id: "\u001b[2J\u009b\u2066", status: "active", idCut: true }, { id: "nul\u0000", status: "archived" }], notice: "fixed" } };
    inspectUpgradeProjectIds.mockReturnValueOnce({ ...inspection, planHash: "internal-sentinel" } as composition.ProjectIdInspection);
    const { body, lines } = await runIds(["project-ids", "inspect", "--offset", "100", "--expect", HASH], paths);
    expect(body).toBeNull();
    expect(inspectUpgradeProjectIds).toHaveBeenCalledWith(paths, { offset: 100, expect: HASH }, TARGET);
    expect(lines).toHaveLength(1);
    expectInert(lines[0]!);
    expect(JSON.parse(lines[0]!)).toEqual(inspection);
    // Neither the upgrade nor the repair runs, and the runner itself touches no file.
    expect(inspectUpgrade).not.toHaveBeenCalled(); expect(applyUpgrade).not.toHaveBeenCalled();
    for (const entry of projectIdEntries.slice(1)) expect(entry).not.toHaveBeenCalled();
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("project-ids CLI runner: through the composition", () => {
  const inspectIds = async (paths: AppPaths, ...flags: string[]) => {
    const { body, lines } = await runIds(["project-ids", "inspect", ...flags], paths);
    expect(body).toBeNull();
    expectInert(lines.join("\n"));
    return JSON.parse(lines.join("\n")) as composition.ProjectIdInspection;
  };

  it("pages every invalid ID in stored byte order under one preflight, and changes neither the database, its witness nor a plan", async () => {
    const paths = resolveAppPaths(join(temporary(), "data"));
    createFencedAt49(paths.databasePath);
    const outside: SeededProject[] = [...OUTSIDE, ...Array.from({ length: 218 }, (_, index): SeededProject => [`bad id ${String(index).padStart(3, "0")}`, index % 2 ? "archived" : "active"])];
    seedProjects(paths, [["plain", "active"], ...[...outside].reverse(), ["also.ok", "archived"]]);
    const before = image(paths), expected = listed(outside);
    const first = await inspectIds(paths);
    expect(Object.keys(first).sort()).toEqual(["listingLimitExceeded", "nextOffset", "offset", "preflight", "projectIds", "schemaVersion", "state", "target", "totalProjects"]);
    expect(first).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, target: TARGET, totalProjects: 232, listingLimitExceeded: false, offset: 0, nextOffset: 100, preflight: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const pages = [first];
    while (pages.length < 5 && pages.at(-1)!.nextOffset !== null) pages.push(await inspectIds(paths, "--offset", String(pages.at(-1)!.nextOffset), "--expect", first.preflight));
    expect(pages.map(({ offset, nextOffset }) => [offset, nextOffset])).toEqual([[0, 100], [100, 200], [200, null]]);
    for (const page of pages) expect(page).toMatchObject({ preflight: first.preflight, projectIds: { count: 230, limit: 100, truncated: true } });
    expect(pages.flatMap(page => page.projectIds.projects)).toEqual(expected);
    expect(image(paths)).toEqual(before);
    expect(existsSync(upgradePlanPath(canonical(paths)))).toBe(false);
  }, 60_000);

  it("prints an empty first page when every ID is valid, and refuses an offset at or beyond the end", async () => {
    const paths = resolveAppPaths(join(temporary(), "data"));
    createFencedAt49(paths.databasePath);
    seedProjects(paths, [["plain", "active"]]);
    const empty = await inspectIds(paths);
    expect(empty).toMatchObject({ totalProjects: 1, offset: 0, nextOffset: null, projectIds: { count: 0, truncated: false, projects: [] } });
    expect((await runIds(["project-ids", "inspect", "--offset", "1", "--expect", empty.preflight], paths))).toMatchObject({ body: INVALID_IDS, lines: [] });
    seedProjects(paths, [["bad id", "active"]]);
    const one = await inspectIds(paths);
    expect((await runIds(["project-ids", "inspect", "--offset", "1", "--expect", one.preflight], paths))).toMatchObject({ body: INVALID_IDS, lines: [] });
  }, 30_000);

  it("refuses a continuation once the database changed, printing nothing of the other snapshot", async () => {
    const paths = resolveAppPaths(join(temporary(), "data"));
    createFencedAt49(paths.databasePath);
    seedProjects(paths, Array.from({ length: 101 }, (_, index): SeededProject => [`bad id ${String(index).padStart(3, "0")}`, "active"]));
    const first = await inspectIds(paths);
    expect(first.nextOffset).toBe(100);
    seedProjects(paths, [["another bad id", "active"]]);
    const { body, lines } = await runIds(["project-ids", "inspect", "--offset", "100", "--expect", first.preflight], paths);
    expect(lines).toEqual([]);
    expect(body).toMatchObject({ code: "upgrade_base_changed", nextStep: "project-ids inspect" });
    // Starting again works, with the changed database's own preflight.
    const again = await inspectIds(paths);
    expect(again.preflight).not.toBe(first.preflight);
    expect(await inspectIds(paths, "--offset", "100", "--expect", again.preflight)).toMatchObject({ offset: 100, nextOffset: null, projectIds: { count: 102 } });
  }, 60_000);

  it("refuses a database the fence does not trust with the state and next step of upgrade inspect", async () => {
    const fenced = resolveAppPaths(join(temporary(), "data")), old = resolveAppPaths(join(temporary(), "data"));
    createFencedAt49(fenced.databasePath);
    seedProjects(fenced, [["bad id", "active"]]);
    rmSync(join(`${canonical(fenced)}.security`, "witness.json"));
    mkdirSync(old.dataDirectory, { mode: 0o700 });
    const database = unmanagedFixtureDatabase(old.databasePath);
    try { database.exec(readFileSync(new URL("../server/infrastructure/sqlite/fixtures/schema-v40.sql", import.meta.url), "utf8")); } finally { database.close(); }
    chmodSync(old.databasePath, 0o600);
    for (const [paths, state] of [[fenced, "fenced"], [old, "pre_fence"]] as const) {
      const { nextStep } = composition.inspectUpgrade(paths, undefined, TARGET);
      const { body, lines } = await runIds(["project-ids", "inspect"], paths);
      expect(lines, state).toEqual([]);
      expect(body, state).toEqual({ code: "upgrade_wrong_state", error: expect.any(String), nextStep, state });
    }
  }, 30_000);

  it("refuses while the controller holds its lock, and gives the generic body without a database, creating none", async () => {
    const paths = resolveAppPaths(join(temporary(), "data"));
    createFencedAt49(paths.databasePath);
    const lock = acquireControllerLock(paths.controllerLockPath);
    try {
      expect(await runIds(["project-ids", "inspect"], paths)).toMatchObject({ body: { code: "upgrade_owner_running", nextStep: "stop the controller" }, lines: [] });
    } finally { lock.release(); }
    // The refusal kept nothing: the next inspection takes both locks.
    expect(await inspectIds(paths)).toMatchObject({ state: "upgrade_needed", totalProjects: 0 });
    const missing = absent().paths;
    expect(await runIds(["project-ids", "inspect"], missing)).toMatchObject({ body: UPGRADE_FAILED, lines: [] });
    expect(existsSync(missing.databasePath)).toBe(false);
    expect(existsSync(missing.controllerLockPath)).toBe(false);
  }, 30_000);
});

describe("upgrade CLI runner: error bodies", () => {
  it("gives an UpgradeError's code, message, next step and bounded details", () => {
    const details = boundedFindings([{ table: "runtime_projects", id: "registration\u0007a", problem: "links to a missing project" }], 1);
    const body = upgradeErrorBody(new UpgradeError("upgrade_mapping_dangling", "upgrade inspect", false, undefined, details));
    expect(body).toEqual({ code: "upgrade_mapping_dangling", error: expect.stringMatching(/^upgrade_mapping_dangling: .* Next step: upgrade inspect\.$/), nextStep: "upgrade inspect",
      details: { findings: [{ table: "runtime_projects", id: "registration\\u{7}a", problem: "links to a missing project" }], count: 1, truncated: false } });
  });

  it.each(["upgrade_backup_failed", "project_ids_backup_failed"] as const)("gives %s its category from the closed list and never its cause", backupCode => {
    const cause = Object.assign(new Error("ENOSPC: /home/operator/secret-token.json"), { code: "ENOSPC", path: "/home/operator/secret-token.json" });
    const failed = (code: typeof backupCode | "upgrade_plan_storage", category: unknown) => new UpgradeError(code, "upgrade apply", false, undefined, undefined, { category: category as "io", cause });
    const plain = { code: backupCode, error: expect.any(String), nextStep: "upgrade apply" };
    for (const category of ["destination", "capacity", "io", "validation", "unknown"]) {
      const error = failed(backupCode, category), body = upgradeErrorBody(error);
      expect(error.cause).toBe(cause);
      expect(body).toEqual({ ...plain, backupCategory: category });
      expect(`${JSON.stringify(body)} ${JSON.stringify(error)}`).not.toMatch(/ENOSPC|home|secret/);
    }
    // Anything outside the list is dropped, and no other refusal prints the field.
    for (const forged of ["/home/operator/secret-token.json", "constructor", "", null, ["io"], { toString: () => "io" }]) {
      const body = upgradeErrorBody(failed(backupCode, forged));
      expect(body).toEqual(plain); expect(body).not.toHaveProperty("backupCategory");
    }
    expect(upgradeErrorBody(failed("upgrade_plan_storage", "io"))).not.toHaveProperty("backupCategory");
    expect(upgradeErrorBody(new UpgradeError(backupCode, "upgrade apply"))).not.toHaveProperty("backupCategory");
    let reads = 0;
    const accessor = Object.defineProperty(new UpgradeError(backupCode, "upgrade apply"), "backupCategory", { configurable: true, get() { reads++; return "io"; } });
    expect(upgradeErrorBody(accessor)).toEqual(plain);
    expect(reads).toBe(0);
    const inherited = new UpgradeError(backupCode, "upgrade apply");
    Reflect.deleteProperty(inherited, "backupCategory");
    Object.setPrototypeOf(inherited, Object.create(UpgradeError.prototype, { backupCategory: { value: "io" } }));
    expect(upgradeErrorBody(inherited)).toEqual(plain);
  });

  it("prints no backup category for the other refusals of a project ID repair", () => {
    for (const code of ["project_ids_plan_invalid", "project_ids_rehearsal_failed", "project_ids_witness_unchanged", "project_ids_outcome_uncertain"] as const) {
      expect(upgradeErrorBody(new UpgradeError(code, "project-ids inspect", false, undefined, undefined, { category: "io", cause: null })), code).not.toHaveProperty("backupCategory");
    }
  });

  it("gives a committed UpgradeError its state and committed flag", () => {
    expect(upgradeErrorBody(new UpgradeError("upgrade_outcome_uncertain", "auth fence resume", true, "fenced"))).toEqual({
      code: "upgrade_outcome_uncertain", error: "upgrade_outcome_uncertain: The upgrade stopped after the security witness was set to pending. The schema transaction committed. Next step: auth fence resume.",
      nextStep: "auth fence resume", state: "fenced", committed: true });
    // Not committed: no flag, as in the provider bodies.
    expect(upgradeErrorBody(new UpgradeError("upgrade_wrong_state", "auth fence establish", false, "pre_fence"))).toEqual({
      code: "upgrade_wrong_state", error: expect.any(String), nextStep: "auth fence establish", state: "pre_fence" });
  });

  it("gives fence and provider errors their fixed provider bodies", () => {
    expect(upgradeErrorBody(new SecurityFenceBackupError())).toEqual({ code: "security_fence_backup_failed",
      error: "The pre-establishment backup failed; nothing was changed. Run auth fence inspect, then establish again." });
    expect(upgradeErrorBody(new SecurityFenceError("security_fence_pending", true))).toEqual({ code: "security_fence_pending",
      error: "Security checkpoint publication is unconfirmed; use protected offline auth fence inspect.", committed: true });
    expect(upgradeErrorBody(new ProviderAdminError("invalid_input"))).toEqual({ code: "invalid_input", error: "Invalid protected provider administration input." });
  });

  it.each(["owner continuity", "owner session"] as const)("gives only the opening's typed %s refusal its reviewed-migration guidance, under the generic code", rule => {
    const invariant = new OwnerContinuityInvariantError(rule);
    expect(invariant.message).toBe(`SQLite application invariant failed (${rule}); startup stopped.`);
    expect(invariant.name).toBe("Error");
    expect(upgradeErrorBody(new UpgradeOwnerContinuityOpeningError(invariant))).toEqual({
      code: "upgrade_failed", error: OWNER_CONTINUITY_OPENING_GUIDANCE, nextStep: "resolve the owner continuity failure" });
    expect({ ...UPGRADE_OWNER_CONTINUITY_OPENING_FAILED }).toEqual({ code: UPGRADE_FAILED.code, error: OWNER_CONTINUITY_OPENING_GUIDANCE, nextStep: "resolve the owner continuity failure" });
    // The invariant outside an opening, and an untyped error with its text, stay generic.
    expect(upgradeErrorBody(invariant)).toEqual({ ...UPGRADE_FAILED });
    expect(upgradeErrorBody(new Error(invariant.message))).toEqual({ ...UPGRADE_FAILED });
    expect(upgradeErrorBody(Object.assign(new Error(invariant.message), { name: "UpgradeOwnerContinuityOpeningError" }))).toEqual({ ...UPGRADE_FAILED });
  });

  it("states that the requested action did not proceed instead of promising that nothing changed", () => {
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).toContain("The requested upgrade or fence action did not proceed.");
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).toContain("the stored revocation of a retired owner session is missing or incomplete");
    expect(OWNER_CONTINUITY_OPENING_GUIDANCE).not.toMatch(/nothing was changed/i);
  });

  it("gives any other error a fixed body without its message", () => {
    for (const error of [new Error("ENOENT: /home/operator/secret-token.json"), Object.assign(new Error("/data/state.sqlite3"), { code: "upgrade_backup_failed" }), "text", null]) {
      expect(upgradeErrorBody(error)).toEqual({ ...UPGRADE_FAILED });
    }
    expect(JSON.stringify(upgradeErrorBody(new Error("/home/operator/secret-token.json")))).not.toMatch(/home|secret|token/);
  });
});

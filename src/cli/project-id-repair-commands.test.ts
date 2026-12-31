import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as composition from "../server/bootstrap/upgrade-maintenance";
import { boundedFindings, UpgradeError } from "../server/infrastructure/sqlite/upgrade-contract";
import { resolveAppPaths } from "../server/paths";
import { createProjectIdsOutput, ProjectIdsOutputError, runProjectIdsCommand, UPGRADE_FAILED, upgradeErrorBody, type ProjectIdsStream, type ProjectIdsWrite } from "./upgrade";

/**
 * The runner of the offline project ID repair over a composition that only
 * answers: what it passes on, what it prints, and what it says when the
 * command failed or its result was lost. The repair itself is covered by the
 * SQLite tests and, through the compiled CLI, by `project-id-repair.test.ts`.
 */
vi.mock("../server/bootstrap/upgrade-maintenance", () => ({
  inspectUpgrade: vi.fn(), applyUpgrade: vi.fn(), inspectUpgradeProjectIds: vi.fn(),
  inspectProjectIdRepair: vi.fn(), applyProjectIdRepair: vi.fn(), inspectProjectIdImports: vi.fn(),
}));
const inspectRepair = vi.mocked(composition.inspectProjectIdRepair), applyRepair = vi.mocked(composition.applyProjectIdRepair), inspectImports = vi.mocked(composition.inspectProjectIdImports);
const entries = [vi.mocked(composition.inspectUpgrade), vi.mocked(composition.applyUpgrade), vi.mocked(composition.inspectUpgradeProjectIds), inspectRepair, applyRepair, inspectImports];

const HASH = "a".repeat(64), TARGET = 64, OPTIONS = { applicationVersion: "0.0.0-fixture", target: TARGET };
const HOSTILE = "old\u0000id\u001b[2J\u009b\u202e\u2028 ";
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const INSPECT = ["project-ids", "inspect", "--mapping", "/operator/mapping.json"], APPLY = ["project-ids", "apply", "--expect", HASH, "--backup-dir", "/operator/backups"], IMPORTS = ["project-ids", "imports"];
const BACKUP = "pre-project-id-repair-v49-0b9f7c1e-52d4-4c3a-9a61-7d2e8f30b415", WITHHELD = "The name of this run's backup cannot be shown here; keep every backup in the directory given with --backup-dir.";
const APPLIED = { schemaVersion: 49, planHash: HASH, alreadyApplied: false, backup: `/operator/backups/${BACKUP}`, planRemoved: true, nextStep: "upgrade inspect" };
const REPLAYED = { ...APPLIED, alreadyApplied: true, backup: null };

const roots: string[] = [];
beforeEach(() => { for (const entry of entries) entry.mockReset(); });
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const absent = () => { const root = mkdtempSync(join(tmpdir(), "cli-project-ids-")); roots.push(root); return { root, paths: resolveAppPaths(join(root, "data"), join(root, "state")) }; };
/** The one call a command makes: exactly this entry, once. */
const expectOnly = (entry: typeof entries[number]) => { for (const candidate of entries) expect(candidate).toHaveBeenCalledTimes(candidate === entry ? 1 : 0); };
async function failure(args: readonly string[], write: ProjectIdsWrite = () => { throw new Error("Nothing may be printed."); }) {
  try { await runProjectIdsCommand(args, absent().paths, write, OPTIONS); } catch (error) { return { error, body: upgradeErrorBody(error) }; }
  throw new Error("The command succeeded.");
}

describe("project-ids repair commands", () => {
  it.each([
    ["the proposal of a mapping", INSPECT, inspectRepair, { state: "upgrade_needed", schemaVersion: 49, planHash: HASH, review: { mappings: [{ from: HOSTILE, to: "new", completedImports: 2 }] }, nextStep: "project-ids apply" },
      [{ mappingFile: "/operator/mapping.json" }, TARGET]],
    ["an applied repair", APPLY, applyRepair, { ...APPLIED, backup: `/operator/\u202ebackups/${BACKUP}` }, [{ expect: HASH }, { directory: "/operator/backups", applicationVersion: "0.0.0-fixture" }, TARGET]],
    ["a confirmed replay", APPLY, applyRepair, REPLAYED, [{ expect: HASH }, { directory: "/operator/backups", applicationVersion: "0.0.0-fixture" }, TARGET]],
    ["the first page of imports", IMPORTS, inspectImports, { preflight: HASH, offset: 0, nextOffset: 100, imports: [{ recordedTargetProjectId: HOSTILE, targetProjectId: "new", actorPrincipalId: "installation" }] }, [{}, TARGET]],
    ["a later page of imports", [...IMPORTS, "--offset", "100", "--expect", HASH], inspectImports, { preflight: HASH, offset: 100, nextOffset: null, imports: [] }, [{ offset: 100, expect: HASH }, TARGET]],
  ] as const)("prints %s as one inert JSON document, from one call", async (_name, args, entry, result, expected) => {
    const { root, paths } = absent(), lines: string[] = [];
    entry.mockReturnValueOnce(result as never);
    await runProjectIdsCommand(args, paths, line => lines.push(line), OPTIONS);
    expectOnly(entry);
    expect(entry).toHaveBeenCalledWith(paths, ...expected);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(RAW_CONTROL);
    expect(JSON.parse(lines[0]!)).toEqual(result);
    expect(readdirSync(root)).toEqual([]);
  });

  it("awaits an asynchronous result", async () => {
    const lines: string[] = [];
    applyRepair.mockReturnValueOnce(Promise.resolve(APPLIED) as never);
    await runProjectIdsCommand(APPLY, absent().paths, line => lines.push(line), OPTIONS);
    expect(JSON.parse(lines[0]!)).toEqual(APPLIED);
  });

  it("reports an uncertain outcome as thrown, with and without the proof of a commit, and does not try again", async () => {
    for (const committed of [true, false]) {
      applyRepair.mockReset();
      applyRepair.mockImplementationOnce(() => { throw new UpgradeError("project_ids_outcome_uncertain", "auth fence resume", committed, "fenced"); });
      const { body } = await failure(APPLY);
      expect(body).toEqual({ code: "project_ids_outcome_uncertain", error: expect.stringContaining("while that is auth fence resume, do not run project-ids apply."), nextStep: "auth fence resume", state: "fenced", ...(committed ? { committed: true } : {}) });
      expect(String(body.error).includes("The repair transaction committed.")).toBe(committed);
      // Neither the confirmation of a finished repair nor an invitation to repeat this one.
      expect(body.error).not.toMatch(/is complete|same command again|confirms the repair/);
      expectOnly(applyRepair);
    }
  });

  it("passes a refusal on with its category and bounded details, and adds nothing", async () => {
    const details = boundedFindings([{ table: "knowledge_projects.id", id: HOSTILE, problem: "target_in_use" }], 1), cause = new Error("ENOSPC: /operator/secret-token.json");
    for (const [error, expected] of [
      [new UpgradeError("project_ids_links_refused", "project-ids inspect", false, "upgrade_needed", details), { nextStep: "project-ids inspect", state: "upgrade_needed", details }],
      [new UpgradeError("project_ids_backup_failed", "project-ids apply", false, undefined, undefined, { category: "capacity", cause }), { nextStep: "project-ids apply", backupCategory: "capacity" }],
    ] as const) {
      applyRepair.mockReset();
      applyRepair.mockImplementationOnce(() => { throw error; });
      const { body } = await failure(APPLY), text = JSON.stringify(body);
      expect(body).toEqual({ code: error.code, error: error.message, ...expected });
      expect(text).not.toMatch(RAW_CONTROL); expect(text).not.toMatch(/ENOSPC|\/operator|secret/);
      expectOnly(applyRepair);
    }
  });

  it("gives an unexpected failure the fixed body, without its text", async () => {
    for (const [args, entry] of [[INSPECT, inspectRepair], [APPLY, applyRepair], [IMPORTS, inspectImports]] as const) {
      for (const mock of entries) mock.mockReset();
      entry.mockImplementationOnce(() => { throw new Error(`ENOENT: /operator/secret-token.json ${HOSTILE}`); });
      const { body } = await failure(args);
      expect(body).toEqual({ ...UPGRADE_FAILED });
      expectOnly(entry);
    }
  });
});

describe("project-ids results that are not delivered", () => {
  const CASES = [
    ["inspect", INSPECT, inspectRepair, {}, { nextStep: "project-ids inspect" }, "No project ID was changed"],
    ["imports", IMPORTS, inspectImports, {}, { nextStep: "project-ids imports" }, "No import was run"],
    ["apply", APPLY, applyRepair, APPLIED, { nextStep: "project-ids apply", committed: true }, "The project ID repair is complete"],
    ["replay", APPLY, applyRepair, REPLAYED, { nextStep: "project-ids apply" }, "was already stored and this run changed nothing"],
  ] as const;

  it.each(CASES)("says what a finished %s did when its write fails, and runs it once", async (outcome, args, entry, result, fields, text) => {
    entry.mockReturnValueOnce(result as never);
    const { error, body } = await failure(args, () => { throw new Error("EPIPE: /operator/secret"); });
    expect(error).toBeInstanceOf(ProjectIdsOutputError);
    expect(body).toEqual({ code: "project_ids_output_unavailable", error: expect.stringContaining(text), ...fields });
    expect(JSON.stringify(body)).not.toMatch(/EPIPE|operator/);
    // Only this run's own repair names its backup and counts as committed.
    expect(String(body.error).includes(`The backup of this run is ${BACKUP} in the directory given with --backup-dir.`)).toBe(outcome === "apply");
    expect(body.error).not.toMatch(/newest|latest/);
    expectOnly(entry);
  });

  it.each([
    ["no name", null], ["a value that is not text", 49], ["an empty name", ""], ["another kind", `/operator/backups/${BACKUP.replace("project-id-repair", "upgrade")}`],
    ["a partial copy", `/operator/backups/.${BACKUP}.partial-abcdef`], ["a renamed copy", `/operator/backups/${BACKUP}-operator`], ["a name without a UUID", "/operator/backups/pre-project-id-repair-v49-x"],
    ["an upper-case UUID", `/operator/backups/pre-project-id-repair-v49-${BACKUP.slice(-36).toUpperCase()}`], ["a line break", `/operator/backups/${BACKUP}\n`],
    ["control characters", `/operator/backups/${BACKUP}\u001b[2J\u202e`], ["a file inside the backup", `/operator/backups/${BACKUP}/state.sqlite3`],
  ] as const)("withholds %s where the backup of a finished repair belongs, and still reports the commit", async (_name, backup) => {
    applyRepair.mockReturnValueOnce({ ...APPLIED, backup } as never);
    const { body } = await failure(APPLY, () => { throw new Error("EPIPE"); });
    expect(body).toEqual({ code: "project_ids_output_unavailable", nextStep: "project-ids apply", committed: true,
      error: `The project ID repair is complete, but its result could not be delivered. Run the same command again: it changes nothing and confirms the repair. ${WITHHELD}` });
    expectOnly(applyRepair);
  });

  function stream(options: { isTTY?: boolean; writable?: boolean; write?: () => unknown } = {}) {
    const listeners: (() => void)[] = [], written: string[] = [];
    const value: ProjectIdsStream = { isTTY: options.isTTY, writable: options.writable ?? true, on: (_event, listener) => { listeners.push(listener); },
      write: chunk => { options.write?.(); written.push(chunk); return true; } };
    return { value, written, fail: () => { for (const listener of listeners) listener(); } };
  }
  const lost = new ProjectIdsOutputError("apply", APPLIED.backup);

  it("writes the line and sets no exit code when it is delivered", () => {
    const stdout = stream(), stderr = stream(), fail = vi.fn();
    createProjectIdsOutput(stdout.value, stderr.value, fail)("{}", lost);
    expect(stdout.written).toEqual(["{}\n"]); expect(stderr.written).toEqual([]); expect(fail).not.toHaveBeenCalled();
  });

  it("reports a stream error after the write once on standard error", () => {
    const stdout = stream(), stderr = stream(), fail = vi.fn();
    createProjectIdsOutput(stdout.value, stderr.value, fail)("{}", lost);
    stdout.fail(); stdout.fail();
    expect(fail).toHaveBeenCalled();
    expect(stderr.written).toHaveLength(1);
    expect(JSON.parse(stderr.written[0]!)).toEqual(upgradeErrorBody(lost));
    expect(stderr.written[0]).toContain(BACKUP); expect(stderr.written[0]).not.toContain("/operator");
  });

  it("throws the same error for a closed stream or a failed write, and leaves the report to the caller", () => {
    for (const options of [{ writable: false }, { write: () => { throw new Error("ENOSPC"); } }]) {
      const stdout = stream(options), stderr = stream(), write = createProjectIdsOutput(stdout.value, stderr.value, vi.fn());
      expect(() => write("{}", lost)).toThrow(lost);
      stdout.fail();
      expect(stdout.written).toEqual([]); expect(stderr.written).toEqual([]);
    }
  });

  it("claims no result when the stream fails before one was written", () => {
    const stdout = stream(), stderr = stream(), fail = vi.fn();
    createProjectIdsOutput(stdout.value, stderr.value, fail);
    stdout.fail();
    expect(fail).toHaveBeenCalledOnce(); expect(stderr.written).toEqual([]);
  });

  it("keeps the terminal choice of the other commands, and only sets the exit code when neither stream works", () => {
    const captured = stream({ isTTY: false }), terminal = stream({ isTTY: true }), fail = vi.fn();
    createProjectIdsOutput(captured.value, terminal.value, fail)("{}", lost);
    expect(terminal.written).toEqual(["{}\n"]); expect(captured.written).toEqual([]);
    terminal.fail();
    expect(fail).toHaveBeenCalledOnce(); expect(terminal.written).toHaveLength(1);

    const stdout = stream(), broken = stream({ write: () => { throw new Error("EPIPE"); } }), failed = vi.fn();
    createProjectIdsOutput(stdout.value, broken.value, failed)("{}", lost);
    expect(() => stdout.fail()).not.toThrow();
    expect(failed).toHaveBeenCalled();
  });
});

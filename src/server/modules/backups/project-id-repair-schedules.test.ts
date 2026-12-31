import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKUP_RECORD_LIMIT } from "@/server/infrastructure/sqlite";
import { inspectProjectIdRepairSchedules, PROJECT_ID_SCHEDULE_PROJECTS, ProjectIdScheduleError, projectIdScheduleFiles, userBackupPolicySchema, type ProjectIdMapping, type ProjectIdScheduleFile } from "./index";
import { writeRecord } from "./records";
import { UserExportRecovery } from "./user-export-recovery";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

const [CURRENT, FORMAT_1, FORMAT_2, RECOVERY] = projectIdScheduleFiles;
/** In byte order. The last one starts with a conforming ID and a U+0000. */
const MAPPINGS: readonly ProjectIdMapping[] = [{ from: " a", to: "space" }, { from: "-x", to: "dash" }, { from: "_x", to: "underscore" }, { from: "a\0b", to: "nul" }];
const EMPTY = { schedules: 0, executions: 0, mutations: 0 };

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** A stopped installation in its own directory. Nothing here opens the database file. */
function installation(records: Partial<Record<ProjectIdScheduleFile, unknown>> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-id-schedules-"))); roots.push(root);
  const databasePath = join(root, "state.sqlite3"), directory = `${databasePath}.backup-operations`;
  writeFileSync(databasePath, "synthetic", { mode: 0o600 });
  const path = (name: ProjectIdScheduleFile) => join(directory, name);
  if (Object.keys(records).length) mkdirSync(directory, { mode: 0o700 });
  for (const [name, record] of Object.entries(records)) writeRecord(join(directory, name), record);
  return { root, databasePath, directory, path, inspect: (mappings = MAPPINGS) => inspectProjectIdRepairSchedules({ databasePath, mappings }) };
}

const settings = (projectId: string) => ({ projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30, id: randomUUID(), version: 1, restoreGeneration: "" });
const job = (projectId: string) => ({ ...settings(projectId), owner: { kind: "installation" } });
const schedule = (projectId: string, patch: Record<string, unknown> = {}) => ({ ...job(projectId), nextAt: null, suspended: null, reason: null, retention: "idle", ...patch });
const run = (configuration: unknown) => ({ executionId: randomUUID(), configuration, dueAt: 1, deadline: null, state: "succeeded", reason: null, finishedAt: null, destination: "/outside/user-export.json", hash: null, bytes: 0 });
const execution = (projectId: string) => ({ ...run(job(projectId)), binding: null });
const ledger = (schedules: unknown[], executions: unknown[] = []) => ({ format: 3, schedules, executions });

const oldSchedule = (projectId: string) => ({ ...settings(projectId), ownerId: "installation", nextAt: null, reason: null, retention: "idle",
  actor: { principalId: "installation", principalKind: "installation", credentialId: "credential", authenticationMethod: "installation_token" } });
const oldExecution = (projectId: string) => run(oldSchedule(projectId));
const mutation = (projectId: string) => ({ ownerId: "installation", key: "key", hash: "hash", response: oldSchedule(projectId) });
const oldLedger = (format: 1 | 2, schedules: unknown[], executions: unknown[] = [], mutations: unknown[] = []) =>
  ({ format, schedules, executions, mutations, ...(format === 2 ? { mutationGeneration: "a".repeat(32) } : {}) });

const journalEntry = () => ({ executionId: randomUUID(), binding: "b".repeat(64), directory: { dev: 1, ino: 2, uid: 3, mode: 4 },
  file: { dev: 1, ino: 2, uid: 3, mode: 4, size: 5, mtimeMs: 6, birthtimeMs: 7 }, checksum: "c".repeat(64), staging: false, confirmation: "d".repeat(64), phase: "publication" });
const journal = (entries: unknown[] = [journalEntry()]) => ({ format: 1, entries });

function refusal(action: () => unknown): { code: string; file: string | null; mapping: number | null } {
  try { action(); } catch (error) {
    expect(error).toBeInstanceOf(ProjectIdScheduleError);
    const { code, file, mapping, message, cause } = error as ProjectIdScheduleError;
    expect(message).toBe(code); expect(cause).toBeUndefined();
    return { code, file, mapping };
  }
  throw new Error("The inspection was accepted.");
}

describe("the schedule files before a project ID repair", () => {
  it("reports an installation without schedules and creates nothing", () => {
    const f = installation();
    expect(f.inspect()).toEqual({ format: 1, affectedProjects: 0, projects: [], truncated: false,
      files: projectIdScheduleFiles.map(name => ({ name, present: false, format: null, bytes: 0, sha256: null, references: EMPTY })) });
    expect(existsSync(f.directory)).toBe(false);
    mkdirSync(f.directory, { mode: 0o700 });
    expect(f.inspect().files.every(file => !file.present)).toBe(true);
    expect(readdirSync(f.directory)).toEqual([]);
  });

  it("counts exact references in the ledger and its retained copies, and binds each file by its bytes", () => {
    const f = installation({
      // `a` is another project than `a` followed by U+0000, and `a b` than ` a`.
      [CURRENT]: ledger([schedule("_x", { suspended: "restored" }), schedule("_x", { enabled: false }), schedule("a"), schedule("a b")], [execution("_x"), execution("a\0b"), execution("other")]),
      [FORMAT_1]: oldLedger(1, [oldSchedule("-x")]),
      [FORMAT_2]: oldLedger(2, [oldSchedule("_x")], [oldExecution("_x"), oldExecution("_x")], [mutation("-x"), mutation("other")]),
      [RECOVERY]: journal(),
    });
    const inventory = f.inspect();
    expect(inventory.files.map(({ name, format, references }) => ({ name, format, references }))).toEqual([
      { name: CURRENT, format: 3, references: { schedules: 2, executions: 2, mutations: 0 } },
      { name: FORMAT_1, format: 1, references: { schedules: 1, executions: 0, mutations: 0 } },
      { name: FORMAT_2, format: 2, references: { schedules: 1, executions: 2, mutations: 1 } },
      { name: RECOVERY, format: 1, references: EMPTY },
    ]);
    for (const file of inventory.files) {
      const bytes = readFileSync(f.path(file.name));
      expect(file).toMatchObject({ present: true, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
    }
    expect(inventory).toMatchObject({ affectedProjects: 3, truncated: false });
    expect(inventory.projects).toEqual([
      { mapping: 1, current: EMPTY, retained: { schedules: 1, executions: 0, mutations: 1 } },
      { mapping: 2, current: { schedules: 2, executions: 1, mutations: 0 }, retained: { schedules: 1, executions: 2, mutations: 0 } },
      { mapping: 3, current: { schedules: 0, executions: 1, mutations: 0 }, retained: EMPTY },
    ]);
    expect(JSON.parse(JSON.stringify(inventory))).toEqual(inventory);
    expect(JSON.stringify(f.inspect())).toBe(JSON.stringify(inventory));
  });

  it.each([1, 2] as const)("reads a current ledger of format %i without migrating it", format => {
    const f = installation({ [CURRENT]: oldLedger(format, [oldSchedule("_x")], [oldExecution("_x")], [mutation("_x")]) }), bytes = readFileSync(f.path(CURRENT));
    expect(f.inspect()).toMatchObject({ files: [{ format }, { present: false }, { present: false }, { present: false }],
      projects: [{ mapping: 2, current: { schedules: 1, executions: 1, mutations: 1 }, retained: EMPTY }] });
    expect(readFileSync(f.path(CURRENT)).equals(bytes)).toBe(true); expect(readdirSync(f.directory)).toEqual([CURRENT]);
  });

  it("only reads: no write, synchronization or change of permissions", () => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]), [FORMAT_2]: oldLedger(2, []), [RECOVERY]: journal() });
    const state = () => [f.directory, ...readdirSync(f.directory).map(name => join(f.directory, name))].map(path => { const stat = lstatSync(path, { bigint: true }); return [path, stat.ino, stat.mode, stat.mtimeNs, stat.ctimeNs]; });
    const before = state(), open = vi.spyOn(fs, "openSync");
    const writers = [vi.spyOn(fs, "fsyncSync"), vi.spyOn(fs, "mkdirSync"), vi.spyOn(fs, "renameSync"), vi.spyOn(fs, "rmSync"), vi.spyOn(fs, "unlinkSync"), vi.spyOn(fs, "chmodSync"), vi.spyOn(fs, "fchmodSync"), vi.spyOn(fs, "writeFileSync")];
    f.inspect();
    expect(open).toHaveBeenCalled();
    for (const [path, flags] of open.mock.calls) {
      expect([CURRENT, FORMAT_2, RECOVERY]).toContain(basename(String(path)));
      expect(Number(flags) & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC)).toBe(0);
      expect(Number(flags) & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    }
    for (const writer of writers) expect(writer).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(state()).toEqual(before);
  });

  it("lists a bounded number of projects and still counts all of them", () => {
    const ids = Array.from({ length: PROJECT_ID_SCHEDULE_PROJECTS + 1 }, (_, index) => `_${String(index).padStart(4, "0")}`);
    const f = installation({ [CURRENT]: ledger([], [...ids].reverse().map(execution)) });
    const inventory = f.inspect(ids.map(from => ({ from, to: `p${from}` })));
    expect(inventory).toMatchObject({ affectedProjects: ids.length, truncated: true, files: [{ references: { executions: ids.length } }, {}, {}, {}] });
    expect(inventory.projects.map(project => project.mapping)).toEqual(ids.slice(0, -1).map((_, index) => index));
  });
});

describe("a new ID that a record already names", () => {
  const cases: Array<[string, ProjectIdScheduleFile, Partial<Record<ProjectIdScheduleFile, unknown>>]> = [
    ["a schedule", CURRENT, { [CURRENT]: ledger([schedule("dash")]) }],
    ["a finished run", CURRENT, { [CURRENT]: ledger([], [execution("dash")]) }],
    ["a receipt of the current ledger", CURRENT, { [CURRENT]: oldLedger(2, [], [], [mutation("dash")]) }],
    ["a schedule of a retained copy", FORMAT_1, { [CURRENT]: ledger([]), [FORMAT_1]: oldLedger(1, [oldSchedule("dash")]) }],
    ["a run of a retained copy", FORMAT_2, { [CURRENT]: ledger([]), [FORMAT_2]: oldLedger(2, [], [oldExecution("dash")]) }],
    ["a receipt of a retained copy", FORMAT_2, { [CURRENT]: ledger([]), [FORMAT_2]: oldLedger(2, [], [], [mutation("dash")]) }],
  ];
  it.each(cases)("is refused in %s", (_, file, records) => {
    expect(refusal(() => installation(records).inspect())).toEqual({ code: "schedule_target_used", file, mapping: 1 });
  });
});

describe("files that cannot be verified", () => {
  type Fixture = ReturnType<typeof installation>;
  const rewrite = (f: Fixture, name: ProjectIdScheduleFile, bytes: string | Buffer) => writeFileSync(f.path(name), bytes);
  const damage: Array<[string, string, ProjectIdScheduleFile, (f: Fixture) => void]> = [
    ["a wrong checksum", "schedule_file_invalid", CURRENT, f => rewrite(f, CURRENT, readFileSync(f.path(CURRENT), "utf8").replace('"version":1', '"version":2'))],
    ["a truncated file", "schedule_file_invalid", CURRENT, f => rewrite(f, CURRENT, readFileSync(f.path(CURRENT)).subarray(0, 100))],
    ["a repeated key", "schedule_file_invalid", CURRENT, f => rewrite(f, CURRENT, readFileSync(f.path(CURRENT), "utf8").replace('{"payload"', '{"sha256":"","payload"'))],
    ["invalid UTF-8", "schedule_file_invalid", CURRENT, f => rewrite(f, CURRENT, Buffer.from(readFileSync(f.path(CURRENT), "latin1").replace("_x", "\xffx"), "latin1"))],
    ["an unknown field", "schedule_file_invalid", CURRENT, f => writeRecord(f.path(CURRENT), { ...ledger([]), extra: true })],
    ["an unknown format", "schedule_file_invalid", CURRENT, f => writeRecord(f.path(CURRENT), { ...ledger([]), format: 4 })],
    ["too many schedules", "schedule_file_invalid", CURRENT, f => writeRecord(f.path(CURRENT), ledger(Array.from({ length: 257 }, () => schedule("a"))))],
    ["a copy of another format", "schedule_file_invalid", FORMAT_1, f => writeRecord(f.path(FORMAT_1), oldLedger(2, []))],
    ["a copy of the current format", "schedule_file_invalid", FORMAT_2, f => writeRecord(f.path(FORMAT_2), ledger([]))],
    ["a damaged journal", "schedule_file_invalid", RECOVERY, f => writeRecord(f.path(RECOVERY), { format: 2, entries: [] })],
    ["an empty file", "schedule_files_unsafe", CURRENT, f => rewrite(f, CURRENT, "")],
    ["a file over the record limit", "schedule_files_unsafe", CURRENT, f => rewrite(f, CURRENT, Buffer.alloc(BACKUP_RECORD_LIMIT + 1, 32))],
    ["a file others can read", "schedule_files_unsafe", CURRENT, f => chmodSync(f.path(CURRENT), 0o644)],
    ["a second name", "schedule_files_unsafe", CURRENT, f => linkSync(f.path(CURRENT), join(f.root, "second.json"))],
    ["a link to a valid file", "schedule_files_unsafe", CURRENT, f => { renameSync(f.path(CURRENT), join(f.root, "moved.json")); symlinkSync(join(f.root, "moved.json"), f.path(CURRENT)); }],
    ["a dangling link in place of a copy", "schedule_files_unsafe", FORMAT_1, f => symlinkSync(join(f.root, "nothing"), f.path(FORMAT_1))],
    ["a directory in place of a copy", "schedule_files_unsafe", FORMAT_2, f => mkdirSync(f.path(FORMAT_2), { mode: 0o700 })],
    ["a records directory others can read", "schedule_files_unsafe", CURRENT, f => chmodSync(f.directory, 0o755)],
    ["a linked records directory", "schedule_files_unsafe", CURRENT, f => { renameSync(f.directory, join(f.root, "moved")); symlinkSync(join(f.root, "moved"), f.directory); }],
    ["a dangling link in place of the records directory", "schedule_files_unsafe", CURRENT, f => { rmSync(f.directory, { recursive: true }); symlinkSync(join(f.root, "nothing"), f.directory); }],
    ["a file in place of the records directory", "schedule_files_unsafe", CURRENT, f => { rmSync(f.directory, { recursive: true }); writeFileSync(f.directory, "", { mode: 0o600 }); }],
  ];
  it.each(damage)("refuses %s", (_, code, file, apply) => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]) });
    apply(f);
    expect(refusal(() => f.inspect())).toEqual({ code, file, mapping: null });
  });

  it.each([[FORMAT_1, oldLedger(1, [])], [FORMAT_2, oldLedger(2, [])], [RECOVERY, journal()]])("refuses %s without the ledger it belongs to", (name, record) => {
    expect(refusal(() => installation({ [name]: record }).inspect())).toEqual({ code: "schedule_files_incomplete", file: CURRENT, mapping: null });
  });

  it("does not take a wrong database path for an installation without schedules", () => {
    const f = installation({ [CURRENT]: ledger([]) }), link = join(f.root, "link.sqlite3");
    symlinkSync(f.databasePath, link);
    for (const databasePath of [join(f.root, "missing.sqlite3"), "state.sqlite3", link, f.directory])
      expect(refusal(() => inspectProjectIdRepairSchedules({ databasePath, mappings: MAPPINGS }))).toEqual({ code: "schedule_files_unsafe", file: null, mapping: null });
  });

  it("gives another digest after a rewrite with the same references", () => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]) }), before = f.inspect();
    writeRecord(f.path(CURRENT), ledger([schedule("_x")]));
    const after = f.inspect();
    expect(after.projects).toEqual(before.projects); expect(after.files[0]!.sha256).not.toBe(before.files[0]!.sha256);
  });

  /** Runs `change` right before the given opening of one file. */
  function interfere(name: ProjectIdScheduleFile, occurrence: number, change: () => void) {
    const original = fs.openSync;
    let seen = 0;
    vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (basename(String(path)) === name && ++seen === occurrence) change();
      return original(path, flags, mode);
    });
  }
  it("reads each file once, and parses and hashes those bytes", () => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]), [FORMAT_2]: oldLedger(2, []), [RECOVERY]: journal() }), open = vi.spyOn(fs, "openSync");
    f.inspect();
    expect(open.mock.calls.map(([path]) => basename(String(path)))).toEqual([CURRENT, FORMAT_2, RECOVERY]);
  });
  it("refuses a file that changes after its only read", () => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]), [RECOVERY]: journal() }), other = Buffer.from(readFileSync(f.path(CURRENT)));
    other[other.length - 1] = 0x20;
    // In place: the inode stays, so only the times of the entry tell the change.
    interfere(RECOVERY, 1, () => { writeFileSync(f.path(CURRENT), other); utimesSync(f.path(CURRENT), new Date(0), new Date(0)); });
    expect(refusal(() => f.inspect())).toEqual({ code: "schedule_files_changed", file: CURRENT, mapping: null });
  });
  it("refuses a ledger that is replaced after it was read", () => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]), [RECOVERY]: journal() });
    interfere(RECOVERY, 1, () => writeRecord(f.path(CURRENT), ledger([schedule("dash")])));
    expect(refusal(() => f.inspect())).toEqual({ code: "schedule_files_changed", file: CURRENT, mapping: null });
  });
  it("refuses a copy that appears after its place was found empty", () => {
    const f = installation({ [CURRENT]: ledger([schedule("_x")]), [RECOVERY]: journal() });
    interfere(RECOVERY, 1, () => writeRecord(f.path(FORMAT_2), oldLedger(2, [oldSchedule("dash")])));
    expect(refusal(() => f.inspect())).toEqual({ code: "schedule_files_changed", file: FORMAT_2, mapping: null });
  });
});

it("accepts and refuses the same recovery journals as the class that writes them", () => {
  const valid = journalEntry(), change = (patch: Record<string, unknown>) => journal([{ ...valid, ...patch }]);
  const journals: Array<[boolean, unknown]> = [
    [true, journal([])], [true, journal()], ...(["publication", "pending", "completed"].map((phase): [boolean, unknown] => [true, change({ phase })])), [true, change({ staging: true })],
    [false, { ...journal(), format: 2 }], [false, { ...journal(), extra: 1 }], [false, journal([valid, valid])], [false, change({ phase: "other" })], [false, change({ executionId: "run" })],
    [false, change({ binding: "b" })], [false, change({ checksum: "c" })], [false, change({ confirmation: "d" })], [false, change({ staging: 1 })], [false, change({ extra: 1 })],
    [false, change({ directory: { ...valid.directory, size: 1 } })], [false, change({ file: { ...valid.file, extra: 1 } })], [false, change({ file: valid.directory })],
    [false, journal(Array.from({ length: 2049 }, journalEntry))],
  ];
  const f = installation({ [CURRENT]: ledger([]) });
  for (const [accepted, record] of journals) {
    writeRecord(f.path(RECOVERY), record);
    const writer = () => new UserExportRecovery(f.directory, userBackupPolicySchema.parse({}), () => []);
    if (accepted) { expect(writer).not.toThrow(); expect(f.inspect().files[3]).toMatchObject({ present: true, format: 1, references: EMPTY }); }
    else { expect(writer).toThrow(); expect(refusal(() => f.inspect())).toEqual({ code: "schedule_file_invalid", file: RECOVERY, mapping: null }); }
  }
});

describe("the mappings", () => {
  const pair = (from: string, to = "new") => ({ from, to });
  it.each<[string, ProjectIdMapping[], number]>([
    ["an empty old ID", [pair("")], 0],
    ["an old ID inside the grammar", [pair("a")], 0],
    ["an old ID of 161 UTF-16 units", [pair(`_${"x".repeat(160)}`)], 0],
    ["an old ID of 162 UTF-16 units in 81 code points", [pair("😀".repeat(81))], 0],
    ["an old ID with a lone surrogate", [pair("\ud800")], 0],
    ["a new ID outside the grammar", [pair("_x", "_y")], 0],
    ["a new ID with a space at its end", [pair("_x", "y ")], 0],
    ["a repeated old ID", [pair("_x"), pair("_x", "other")], 1],
    ["a repeated new ID", [pair("_x"), pair("_y")], 1],
    ["an order other than the one of the UTF-8 bytes", [pair("😀"), pair("\uff5e", "other")], 1],
  ])("refuses %s", (_, mappings, mapping) => {
    expect(refusal(() => installation().inspect(mappings))).toEqual({ code: "mapping_invalid", file: null, mapping });
  });

  it("accepts old IDs of the released archive import: white space, U+FEFF and U+0000", () => {
    const from = [" ", `_${"x".repeat(159)}`, "a\0", "\ufeffa", "\uff5e", "😀".repeat(80)], f = installation({ [CURRENT]: ledger(from.map(id => schedule(id))) });
    expect(f.inspect(from.map((id, index) => pair(id, `new-${index}`))).projects.map(project => [project.mapping, project.current.schedules])).toEqual(from.map((_, index) => [index, 1]));
  });
});

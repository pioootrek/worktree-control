import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { BACKUP_RECORD_LIMIT, parseBackupRecord, readBoundedJson } from "@/server/infrastructure/sqlite";
import { isKnowledgeProjectId } from "@/server/modules/identity";
import { readPrivateBoundedFile, validateSensitivePath } from "@/server/private-storage";
import { ledgerSchema } from "./user-schedule-ledger";
import { legacyLedgerSchemas } from "./user-schedule-migration";

/**
 * What the export schedule files beside a stopped database say about the
 * project IDs an offline repair is about to change. Read-only: it creates,
 * synchronizes, migrates and corrects nothing, follows no link, and opens only
 * the four files named here, never an export target.
 *
 * The files stay as they are. An SQLite restore does not rewind them and the
 * repair does not rewrite them, so a schedule on an old ID stops as
 * `project_unavailable` and its history keeps the old ID.
 *
 * The caller holds the controller and database locks, puts the result in the
 * plan, and calls again before the backup and before the witness goes pending:
 * any difference is a refusal. It is not a check for after the repair, when new
 * schedules may already name a new ID.
 */

export const projectIdScheduleFiles = Object.freeze([
  "user-schedules.json", "user-schedules.format-1.json", "user-schedules.format-2.json", "user-export-recovery.json",
] as const);
export type ProjectIdScheduleFile = (typeof projectIdScheduleFiles)[number];
/** The most projects one inventory lists. The counts per file are always complete. */
export const PROJECT_ID_SCHEDULE_PROJECTS = 256;

export interface ProjectIdMapping { readonly from: string; readonly to: string }
export interface ProjectIdScheduleRequest {
  /** The canonical absolute path of the database, as its owner resolved it. */
  readonly databasePath: string;
  /** Exact stored IDs and their replacements, in ascending UTF-8 byte order of `from`. */
  readonly mappings: readonly ProjectIdMapping[];
}

/** How often records name an ID that is about to change. */
export interface ProjectIdScheduleReferences { schedules: number; executions: number; mutations: number }
export interface ProjectIdScheduleFileReport {
  name: ProjectIdScheduleFile;
  present: boolean;
  /** Null, like `sha256`, when the file is absent. */
  format: number | null;
  bytes: number;
  /** Of the exact bytes. */
  sha256: string | null;
  /** Always zero for the recovery journal, which names runs and never a project. */
  references: ProjectIdScheduleReferences;
}
export interface ProjectIdScheduleProject {
  /** The position in the request's mappings, so that no stored text is repeated here. */
  mapping: number;
  /** In `user-schedules.json`. */
  current: ProjectIdScheduleReferences;
  /** In the copies kept from earlier formats. */
  retained: ProjectIdScheduleReferences;
}
/** Plain JSON: the same files and mappings give the same value. */
export interface ProjectIdScheduleInventory {
  format: 1;
  /** All of `projectIdScheduleFiles`, in that order. */
  files: ProjectIdScheduleFileReport[];
  /** How many mappings have a reference in any file. */
  affectedProjects: number;
  /** The first `PROJECT_ID_SCHEDULE_PROJECTS` of them, in mapping order. */
  projects: ProjectIdScheduleProject[];
  truncated: boolean;
}

/**
 * - `mapping_invalid`: the mappings are not well-formed, sorted and unique pairs from outside the project ID grammar into it.
 * - `schedule_files_unsafe`: a path, link, owner, permission or size is not acceptable, or a read failed.
 * - `schedule_files_changed`: a file changed during this inspection.
 * - `schedule_file_invalid`: not a record of a supported format with its checksum.
 * - `schedule_files_incomplete`: the current ledger is missing although files that only exist beside one are there.
 * - `schedule_target_used`: a record already names the new ID, so old work would attach itself to the repaired project.
 */
export type ProjectIdScheduleErrorCode =
  | "mapping_invalid" | "schedule_files_unsafe" | "schedule_files_changed" | "schedule_file_invalid" | "schedule_files_incomplete" | "schedule_target_used";
/** Carries fixed codes, a fixed file name and a position: never a path, stored text or the original error. */
export class ProjectIdScheduleError extends Error {
  constructor(readonly code: ProjectIdScheduleErrorCode, readonly file: ProjectIdScheduleFile | null = null, readonly mapping: number | null = null) {
    super(code);
    this.name = "ProjectIdScheduleError";
  }
}

type ReferenceKind = keyof ProjectIdScheduleReferences;
interface Contents { format: number; references: Array<readonly [ReferenceKind, string]> }

const [format1Schema, format2Schema] = legacyLedgerSchemas;
const currentSchema = z.discriminatedUnion("format", [...legacyLedgerSchemas, ledgerSchema]);
function ledger(value: z.infer<typeof currentSchema>): Contents {
  const references: Contents["references"] = [];
  for (const schedule of value.schedules) references.push(["schedules", schedule.projectId]);
  for (const execution of value.executions) references.push(["executions", execution.configuration.projectId]);
  if (value.format !== 3) for (const mutation of value.mutations) references.push(["mutations", mutation.response.projectId]);
  return { format: value.format, references };
}

/** The journal of `UserExportRecovery`, whose schema is private to that class; a test keeps both in agreement. */
const identity = z.strictObject({ dev: z.number(), ino: z.number(), uid: z.number(), mode: z.number(), size: z.number(), mtimeMs: z.number(), birthtimeMs: z.number() });
const recoverySchema = z.strictObject({ format: z.literal(1), entries: z.array(z.strictObject({
  executionId: z.uuid(), binding: z.string().length(64), directory: identity.pick({ dev: true, ino: true, uid: true, mode: true }), file: identity,
  checksum: z.string().length(64), staging: z.boolean(), confirmation: z.string().length(64), phase: z.enum(["publication", "pending", "completed"]),
})).max(2048) });

const CONTENTS: Readonly<Record<ProjectIdScheduleFile, (record: unknown) => Contents>> = {
  "user-schedules.json": record => ledger(parseBackupRecord(record, currentSchema)),
  "user-schedules.format-1.json": record => ledger(parseBackupRecord(record, format1Schema)),
  "user-schedules.format-2.json": record => ledger(parseBackupRecord(record, format2Schema)),
  "user-export-recovery.json": record => {
    const { format, entries } = parseBackupRecord(record, recoverySchema);
    if (new Set(entries.map(entry => entry.executionId)).size !== entries.length) throw new Error("Ambiguous recovery journal.");
    return { format, references: [] };
  },
};

function guarded<T>(code: ProjectIdScheduleErrorCode, file: ProjectIdScheduleFile | null, action: () => T): T {
  try { return action(); } catch { throw new ProjectIdScheduleError(code, file); }
}

/** The entry itself, never what a link names. Null only when it does not exist. */
function entry(path: string): string | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface Observed { name: ProjectIdScheduleFile; path: string; seen: string | null; record: { bytes: Buffer; contents: Contents } | null }
function read(directory: string, name: ProjectIdScheduleFile): Observed {
  const path = join(directory, name);
  const { seen, bytes } = guarded("schedule_files_unsafe", name, () => {
    // Also refuses a link in place of the directory, and a directory that is not private.
    validateSensitivePath(path, [], true);
    const present = entry(path);
    return { seen: present, bytes: present === null ? null : readPrivateBoundedFile(path, BACKUP_RECORD_LIMIT) };
  });
  if (bytes === null) return { name, path, seen, record: null };
  const contents = guarded("schedule_file_invalid", name, () => CONTENTS[name](readBoundedJson(path, BACKUP_RECORD_LIMIT, true)));
  // The record was parsed from a second read. The digest speaks for it only if the bytes stayed the same.
  const again = guarded("schedule_files_changed", name, () => readPrivateBoundedFile(path, BACKUP_RECORD_LIMIT));
  if (!again.equals(bytes)) throw new ProjectIdScheduleError("schedule_files_changed", name);
  return { name, path, seen, record: { bytes, contents } };
}

const conforms: (id: string) => boolean = isKnowledgeProjectId;
/** The positions of the old and of the new IDs. */
function positions(mappings: readonly ProjectIdMapping[]): { from: Map<string, number>; to: Map<string, number> } {
  const from = new Map<string, number>(), to = new Map<string, number>();
  let previous: Buffer | null = null;
  for (const [index, mapping] of mappings.entries()) {
    const bytes = Buffer.from(mapping.from, "utf8");
    const valid = mapping.from !== "" && !conforms(mapping.from) && conforms(mapping.to) && !to.has(mapping.to)
      // A lone surrogate has no UTF-8 form: encoded, it would pass for another ID.
      && bytes.toString("utf8") === mapping.from && (previous === null || Buffer.compare(previous, bytes) < 0);
    if (!valid) throw new ProjectIdScheduleError("mapping_invalid", null, index);
    previous = bytes;
    from.set(mapping.from, index); to.set(mapping.to, index);
  }
  return { from, to };
}

const none = (): ProjectIdScheduleReferences => ({ schedules: 0, executions: 0, mutations: 0 });

/** Throws only `ProjectIdScheduleError`. See the head of this file for when to call it. */
export function inspectProjectIdRepairSchedules({ databasePath, mappings }: ProjectIdScheduleRequest): ProjectIdScheduleInventory {
  const { from, to } = positions(mappings);
  // A wrong path must not pass for an installation without schedules.
  guarded("schedule_files_unsafe", null, () => {
    validateSensitivePath(databasePath);
    if (!lstatSync(databasePath).isFile()) throw new Error("Not a database file.");
  });
  const records = projectIdScheduleFiles.map(name => read(`${databasePath}.backup-operations`, name));
  // The four files are reported together, so none may have come, gone or changed while another one was read.
  for (const { name, path, seen } of records) {
    if (guarded("schedule_files_unsafe", name, () => entry(path)) !== seen) throw new ProjectIdScheduleError("schedule_files_changed", name);
  }
  // Every start writes the ledger, after a copy and before the journal: alone, neither tells which schedules there are.
  if (!records[0]!.record && records.some(({ record }) => record)) throw new ProjectIdScheduleError("schedule_files_incomplete", "user-schedules.json");

  const projects = new Map<number, ProjectIdScheduleProject>();
  const files = records.map(({ name, record }): ProjectIdScheduleFileReport => {
    const references = none();
    if (!record) return { name, present: false, format: null, bytes: 0, sha256: null, references };
    for (const [kind, projectId] of record.contents.references) {
      const target = to.get(projectId);
      if (target !== undefined) throw new ProjectIdScheduleError("schedule_target_used", name, target);
      const mapping = from.get(projectId);
      if (mapping === undefined) continue;
      let project = projects.get(mapping);
      if (!project) projects.set(mapping, project = { mapping, current: none(), retained: none() });
      references[kind]++;
      project[name === "user-schedules.json" ? "current" : "retained"][kind]++;
    }
    return { name, present: true, format: record.contents.format, bytes: record.bytes.length, sha256: createHash("sha256").update(record.bytes).digest("hex"), references };
  });
  const affected = [...projects.values()].sort((left, right) => left.mapping - right.mapping);
  return { format: 1, files, affectedProjects: affected.length, projects: affected.slice(0, PROJECT_ID_SCHEDULE_PROJECTS), truncated: affected.length > PROJECT_ID_SCHEDULE_PROJECTS };
}

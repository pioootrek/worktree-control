import { lstatSync, realpathSync, unlinkSync, type Stats } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { readBoundedJson } from "@/server/infrastructure/sqlite";
import { syncDirectory, validatePrivateDirectory } from "@/server/private-storage";
import type { UserBackupResult } from "@/shared/contracts/user-backup-results";
import { artifactSchema, describesExecution, type UserExportExecution as Execution } from "./user-export-artifact";
import { readRecord, recordHash, writeRecord } from "./records";
import { UserBackupError, type UserBackupPolicy } from "./user-policy";

const identitySchema = z.object({ dev: z.number(), ino: z.number(), uid: z.number(), mode: z.number(), size: z.number(), mtimeMs: z.number(), birthtimeMs: z.number() }).strict();
const directorySchema = identitySchema.pick({ dev: true, ino: true, uid: true, mode: true });
const snapshotSchema = z.object({ executionId: z.uuid(), binding: z.string().length(64), directory: directorySchema, file: identitySchema, checksum: z.string().length(64), staging: z.boolean() }).strict();
const recoverySchema = snapshotSchema.extend({ confirmation: z.string().length(64), phase: z.enum(["publication", "pending", "completed"]) }).strict();
/** Shared with the read-only inventory before a project ID repair. */
export const recoveryJournalSchema = z.object({ format: z.literal(1), entries: z.array(recoverySchema).max(2048) }).strict();
type Snapshot = z.infer<typeof snapshotSchema>;
type Entry = z.infer<typeof recoverySchema>;
const fileIdentity = (stat: Stats) => ({ dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs, birthtimeMs: stat.birthtimeMs });
const parentIdentity = (stat: Stats) => ({ dev: stat.dev, ino: stat.ino, uid: stat.uid, mode: stat.mode });
function statOptional(path: string): Stats | null {
  try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
function refuse(): never { throw new UserBackupError("changed"); }
function privateOwned(stat: Stats): boolean { return (!process.getuid || stat.uid === process.getuid()) && !(stat.mode & 0o077); }

/** Operator recovery journal, outside mutation receipts and SQLite restore. No independent locks. */
export class UserExportRecovery {
  private readonly path: string;
  private ledger: z.infer<typeof recoveryJournalSchema>;
  unavailable = false;
  constructor(recordDirectory: string, private readonly policy: UserBackupPolicy, private readonly executions: () => readonly Execution[]) {
    this.path = join(recordDirectory, "user-export-recovery.json");
    this.ledger = readRecord(this.path, recoveryJournalSchema) ?? { format: 1, entries: [] };
    if (new Set(this.ledger.entries.map(value => value.executionId)).size !== this.ledger.entries.length) refuse();
  }
  private stagingPath(execution: Execution): string | null {
    // Derive from the recorded destination so changing CLI targets cannot orphan history.
    return execution.destination ? join(dirname(execution.destination), `.user-export-${execution.executionId}.partial`) : null;
  }
  protected(id: string): boolean {
    if (this.entry(id)?.phase === "pending") return true;
    const execution = this.executions().find(value => value.executionId === id);
    const staging = execution && this.stagingPath(execution);
    // A timeout or crash can precede recordPublication. Keep that execution as well.
    return Boolean(staging && statOptional(staging));
  }
  charge(execution: Execution): number {
    const entry = this.entry(execution.executionId), staging = this.stagingPath(execution);
    const final = statOptional(execution.destination), partial = staging ? statOptional(staging) : null;
    const sameFile = final && partial && final.dev === partial.dev && final.ino === partial.ino;
    const physical = (final?.size ?? 0) + (sameFile ? 0 : partial?.size ?? 0);
    // Include staging even without a publication stamp; count known hardlink aliases once.
    // The saved charge survives an absent but not durably settled unlink.
    return Math.max(physical, entry?.phase === "pending" ? entry.file.size : 0);
  }
  /** Finished exports that still have a file, oldest first. Metadata only: no content is read. */
  list(): UserBackupResult<"user_export.recovery_list">["items"] {
    return this.executions().flatMap(value => {
      if (value.state !== "failed" && value.state !== "interrupted" && value.state !== "succeeded") return [];
      const entry = this.entry(value.executionId);
      if (entry?.phase === "completed") return [];
      let bytes: number | null = null;
      try {
        const staging = this.stagingPath(value);
        if (entry?.phase !== "pending" && !statOptional(value.destination) && !(staging && statOptional(staging))) return [];
        bytes = this.charge(value);
      } catch { /* Surface an unreadable candidate for explicit inspection, never deletion. */ }
      return [{ ...this.summary(value, entry), bytes }];
    });
  }
  preview(executionId: string): UserBackupResult<"user_export.recovery_preview"> {
    const execution = this.execution(executionId), entry = this.entry(executionId);
    if (entry && entry.phase !== "publication") {
      if (entry.phase === "pending") this.remaining(execution, entry);
      return { ...this.summary(execution, entry), bytes: entry.file.size, staging: entry.staging, eligible: entry.phase === "pending", confirmation: entry.confirmation };
    }
    const snapshot = this.inspect(execution);
    return { ...this.summary(execution, entry), bytes: snapshot.file.size, staging: snapshot.staging, eligible: true, confirmation: recordHash(snapshot) };
  }
  /** `commit` is called once, after every check and before the first change. A completed cleanup answers again without one more change. */
  cleanup(executionId: string, confirmation: string, commit: () => void): UserBackupResult<"user_export.recovery_cleanup"> {
    const execution = this.execution(executionId);
    let entry = this.entry(execution.executionId);
    if (entry && entry.phase !== "publication") {
      if (entry.confirmation !== confirmation) refuse();
      if (entry.phase === "pending") this.remaining(execution, entry);
      commit();
      if (entry.phase === "completed") return { executionId, bytes: entry.file.size };
    } else {
      const snapshot = this.inspect(execution);
      if (recordHash(snapshot) !== confirmation) refuse();
      entry = { ...snapshot, confirmation, phase: "pending" };
      commit();
      this.put(entry); // Durable intent precedes any unlink. Failed fsync fences new work.
    }
    const { parent, destination, staging } = this.paths(execution);
    // Every surviving name is checked before each unlink; absence needs the saved intent.
    this.remaining(execution, entry);
    if (statOptional(staging)) { unlinkSync(staging); syncDirectory(parent); }
    this.remaining(execution, entry);
    if (statOptional(destination)) { unlinkSync(destination); syncDirectory(parent); }
    syncDirectory(parent);
    this.remaining(execution, entry);
    if (statOptional(destination) || statOptional(staging)) refuse();
    entry = { ...entry, phase: "completed" };
    this.put(entry); // Charge changes only after this durable boundary.
    return { executionId, bytes: entry.file.size };
  }
  /** Pin new publication identity before linking final name; historical exports use operator preview. */
  recordPublication(execution: Execution, staging: string): void {
    const paths = this.paths(execution);
    if (paths.staging !== staging || statOptional(paths.destination)) refuse();
    const snapshot = this.snapshot(execution, staging, true);
    const stat = lstatSync(staging); if (stat.nlink !== 1) refuse();
    this.put({ ...snapshot, confirmation: recordHash(snapshot), phase: "publication" });
  }
  private execution(id: string): Execution {
    const execution = this.executions().find(value => value.executionId === id);
    if (!execution) throw new UserBackupError("missing");
    if (execution.state !== "failed" && execution.state !== "interrupted" && execution.state !== "succeeded") refuse();
    return execution;
  }
  /** What a recovery operation may tell about a run: never its owner, project, target, path or content. */
  private summary(execution: Execution, entry: Entry | undefined) {
    return { executionId: execution.executionId, state: execution.state as "succeeded" | "failed" | "interrupted", recoveryState: entry?.phase ?? null,
      dueAt: new Date(execution.dueAt).toISOString(), finishedAt: execution.finishedAt };
  }
  private entry(id: string): Entry | undefined { return this.ledger.entries.find(value => value.executionId === id); }
  private paths(execution: Execution): { parent: string; destination: string; staging: string } {
    const config = execution.configuration;
    const target = this.policy.targets.find(value => value.id === config.targetId);
    if (!target || config.scope !== "knowledge-discussions") throw new UserBackupError("policy");
    const parent = resolve(target.directory);
    if (realpathSync(parent) !== parent) refuse(); // No directory aliases, including ancestor symlinks.
    validatePrivateDirectory(parent);
    const stat = lstatSync(parent); if (!stat.isDirectory() || !privateOwned(stat)) refuse();
    const destination = join(parent, `user-export-${execution.executionId}.json`);
    if (execution.destination !== destination) refuse();
    return { parent, destination, staging: join(parent, `.user-export-${execution.executionId}.partial`) };
  }
  private binding(execution: Execution): string {
    return execution.binding ?? recordHash({ executionId: execution.executionId, configuration: execution.configuration, dueAt: execution.dueAt, destination: execution.destination, deadline: execution.deadline });
  }
  private snapshot(execution: Execution, path: string, staging: boolean): Snapshot {
    const paths = this.paths(execution), before = lstatSync(path);
    if (!before.isFile() || !privateOwned(before)) refuse();
    const envelope = z.object({ payload: artifactSchema, sha256: z.string() }).strict().parse(readBoundedJson(path, 4 * 1024 ** 2, true, true));
    const artifact = envelope.payload, checksum = recordHash(artifact);
    if (envelope.sha256 !== checksum || (execution.hash !== null && execution.hash !== checksum) || !describesExecution(artifact, execution)) refuse();
    const after = lstatSync(path);
    if (recordHash(fileIdentity(before)) !== recordHash(fileIdentity(after)) || before.nlink !== after.nlink) refuse();
    return { executionId: execution.executionId, binding: this.binding(execution), directory: parentIdentity(lstatSync(paths.parent)), file: fileIdentity(after), checksum, staging };
  }
  private inspect(execution: Execution): Snapshot {
    const { destination, staging } = this.paths(execution), final = statOptional(destination), alias = statOptional(staging);
    if (!final && !alias) refuse();
    if (alias && (!alias.isFile() || (final && (alias.dev !== final.dev || alias.ino !== final.ino)))) refuse();
    const file = final ?? alias!;
    if (file.nlink !== Number(Boolean(final)) + Number(Boolean(alias))) refuse();
    const snapshot = this.snapshot(execution, final ? destination : staging, Boolean(alias));
    const entry = this.entry(execution.executionId);
    if (entry && (entry.binding !== snapshot.binding || recordHash(entry.directory) !== recordHash(snapshot.directory) || recordHash(entry.file) !== recordHash(snapshot.file) || entry.checksum !== snapshot.checksum)) refuse();
    return snapshot;
  }
  private remaining(execution: Execution, entry: Entry): void {
    const paths = this.paths(execution);
    if (entry.binding !== this.binding(execution) || recordHash(entry.directory) !== recordHash(parentIdentity(lstatSync(paths.parent)))) refuse();
    const final = statOptional(paths.destination), alias = statOptional(paths.staging);
    if (alias && !entry.staging) refuse();
    const count = Number(Boolean(final)) + Number(Boolean(alias));
    for (const [path, stat] of [[paths.destination, final], [paths.staging, alias]] as const) {
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== count || recordHash(fileIdentity(stat)) !== recordHash(entry.file)) refuse();
      const snapshot = this.snapshot(execution, path, Boolean(alias));
      if (snapshot.checksum !== entry.checksum || recordHash(snapshot.file) !== recordHash(entry.file)) refuse();
    }
  }
  private put(entry: Entry): void {
    const live = new Set(this.executions().map(value => value.executionId));
    // Pending intents are never retired. Publication evidence is pinned by execution pruning.
    const entries = this.ledger.entries.filter(value => value.executionId !== entry.executionId && (live.has(value.executionId) || value.phase === "pending"));
    if (entries.length >= 2048) throw new UserBackupError("limit");
    const ledger = { format: 1 as const, entries: [...entries, entry] };
    try { writeRecord(this.path, ledger); this.ledger = ledger; }
    catch (error) { this.unavailable = true; throw error; }
  }
}

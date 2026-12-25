import { admitWithRetry, databaseAdmissionFailure } from "@/server/database-admission";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, lstatSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { privateDirectory, syncDirectory } from "@/server/private-storage";
import { USER_EXPORT_ARTIFACT_BYTES, userExportReasons, userExportStates, userScheduleSuspensions, type UserExportReason, type UserScheduleSuspension } from "@/shared/contracts/user-backup-results";
import { userScheduleSettings, type UserScheduleSettings } from "@/shared/contracts/user-backup-operations";
import { artifactSchema, describesExecution, ownerSchema, sameOwner, type ScheduleOwner, type UserExportArtifact } from "./user-export-artifact";
import { UserExportRecovery } from "./user-export-recovery";
import type { BackupOperations } from "./backup-operations";
import { BackupError } from "./policy";
import { readRecord, writeRecord, recordHash } from "./records";
import { migrateUserSchedules, legacyLedgerSchemas } from "./user-schedule-migration";
import { UserBackupError, userBackupPolicySchema, type UserBackupPolicy } from "./user-policy";

const settings = userScheduleSettings.extend({ projectId: z.string().min(1).max(160) });
/** What one version of a schedule asks for. A queued run keeps the job it was accepted with. */
const jobSchema = settings.extend({ id: z.uuid(), owner: ownerSchema, version: z.number().int().positive(), restoreGeneration: z.string() });
const scheduleSchema = jobSchema.extend({
  nextAt: z.number().nullable(), suspended: z.enum(userScheduleSuspensions).nullable(), reason: z.enum(userExportReasons).nullable(), retention: z.enum(["idle", "succeeded", "failed"]),
});
const executionSchema = z.strictObject({
  executionId: z.uuid(), configuration: jobSchema, dueAt: z.number(), deadline: z.number().nullable(), state: z.enum(userExportStates),
  reason: z.enum(userExportReasons).nullable(), finishedAt: z.string().nullable(), destination: z.string(), hash: z.string().nullable(),
  bytes: z.number().nonnegative(), binding: z.string().length(64).nullable(),
});
const ledgerSchema = z.strictObject({ format: z.literal(3), schedules: z.array(scheduleSchema).max(256), executions: z.array(executionSchema).max(2048) });
export type ScheduleLedger = z.infer<typeof ledgerSchema>;
export type StoredSchedule = z.infer<typeof scheduleSchema>;
export type StoredExecution = z.infer<typeof executionSchema>;

const MAX_SCHEDULES = 256;
const RECENT_EXECUTIONS = 50;

export interface UserScheduleDependencies {
  /**
   * Whether the stored owner may export the project now, on its current
   * grants: `null`, or why not. Called inside an admitted phase, at every
   * dispatch and again before every publication.
   */
  refusal: (owner: ScheduleOwner, projectId: string) => UserScheduleSuspension | null;
  exportDiscussions: (projectId: string, maxBytes: number) => Record<string, unknown>;
  clock?: () => number;
  restoreGeneration?: () => string;
}

/** Stops a run and its schedule: the owner may not export the project any more. */
class Suspension extends Error { constructor(readonly reason: UserScheduleSuspension) { super(reason); } }

/**
 * Durable export schedules. The ledger is a file beside the database, so an
 * SQLite restore never rewinds it. The operations decide who may call; this
 * class decides, for every run, whether the stored owner may still export.
 */
export class UserSchedules {
  readonly policy: UserBackupPolicy;
  readonly recovery: UserExportRecovery;
  private ledger: ScheduleLedger;
  private readonly path: string;
  private readonly now: () => number;
  private readonly restoreGeneration: string;
  private closed = false;
  private broken = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(policy: UserBackupPolicy, private readonly backups: BackupOperations, private readonly deps: UserScheduleDependencies) {
    this.policy = userBackupPolicySchema.parse(policy);
    for (const target of this.policy.targets) Object.freeze(target);
    Object.freeze(this.policy.targets); Object.freeze(this.policy.projects); Object.freeze(this.policy);
    this.now = deps.clock ?? Date.now;
    this.restoreGeneration = deps.restoreGeneration?.() ?? "";
    this.path = join(backups.recordDirectory, "user-schedules.json");
    const stored = readRecord(this.path, z.discriminatedUnion("format", [...legacyLedgerSchemas, ledgerSchema]));
    if (stored === null) this.ledger = { format: 3, schedules: [], executions: [] };
    else if (stored.format === 3) this.ledger = stored;
    else {
      // The previous controller refuses format 3. This copy is what an operator puts back to return to it.
      writeRecord(join(backups.recordDirectory, `user-schedules.format-${stored.format}.json`), stored);
      this.ledger = migrateUserSchedules(stored);
    }
    this.recovery = new UserExportRecovery(backups.recordDirectory, this.policy, () => this.ledger.executions);
    for (const schedule of this.ledger.schedules) {
      if (schedule.enabled && schedule.suspended === null && schedule.restoreGeneration !== this.restoreGeneration) this.suspend(schedule, "restored");
    }
    for (const execution of this.ledger.executions) if (execution.state === "queued" || execution.state === "running") this.settleInterrupted(execution);
    this.save();
  }

  /** A complete file that a stopped controller had published counts only under the current policy and rights. */
  private settleInterrupted(execution: StoredExecution): void {
    execution.state = "interrupted"; execution.reason = "interrupted"; execution.finishedAt = this.iso();
    const job = execution.configuration;
    try {
      if (execution.binding !== null || job.restoreGeneration !== this.restoreGeneration || execution.deadline === null || this.now() >= execution.deadline) return;
      this.validate(job);
      const artifact = this.readArtifact(execution);
      syncDirectory(this.target(job));
      execution.hash = recordHash(artifact); execution.bytes = lstatSync(execution.destination).size;
      execution.state = "succeeded"; execution.reason = null;
    } catch { /* Preserve the interruption and all unrecognized evidence. */ }
  }

  /** The policy and then the owner, for one run. */
  private validate(job: UserScheduleSettings & { id: string; owner: ScheduleOwner }): void {
    if (!this.withinPolicy(job)) throw new UserBackupError("policy");
    const refusal = this.deps.refusal(job.owner, job.projectId);
    if (refusal) throw new Suspension(refusal);
  }
  private withinPolicy(job: UserScheduleSettings & { id: string; owner: ScheduleOwner }): boolean {
    return this.policy.enabled && this.policy.scopes.includes(job.scope) && this.policy.projects.includes(job.projectId) && this.policy.targets.some(value => value.id === job.targetId)
      && job.intervalSeconds >= this.policy.minIntervalSeconds && job.retainCount <= this.policy.retainCount && job.retainDays <= this.policy.retainDays
      && !(job.enabled && this.ledger.schedules.filter(value => value.enabled && value.id !== job.id && sameOwner(value.owner, job.owner)).length >= this.policy.maxSchedules);
  }
  private admission(): void {
    if (this.closed || this.broken || this.recovery.unavailable) throw new UserBackupError("busy");
    try { this.backups.assertAdmission(); } catch { throw new UserBackupError("busy"); }
  }
  get busy(): boolean { try { this.admission(); return false; } catch { return true; } }

  schedule(id: string): Readonly<StoredSchedule> | null { return this.ledger.schedules.find(value => value.id === id) ?? null; }
  execution(id: string): Readonly<StoredExecution> | null { return this.ledger.executions.find(value => value.executionId === id) ?? null; }
  schedules(): ReadonlyArray<StoredSchedule> { return this.ledger.schedules; }
  /** Newest first. */
  executions(): ReadonlyArray<StoredExecution> { return [...this.ledger.executions].reverse(); }
  remaining(owner: ScheduleOwner): number {
    return Math.max(0, Math.min(MAX_SCHEDULES - this.ledger.schedules.length, this.policy.maxSchedules - this.owned(owner)));
  }
  private owned(owner: ScheduleOwner): number { return this.ledger.schedules.filter(value => sameOwner(value.owner, owner)).length; }
  /** Why an enabled schedule exports nothing although it is not suspended. */
  attention(schedule: StoredSchedule): UserExportReason | null {
    if (!schedule.enabled || schedule.suspended !== null) return null;
    return this.broken ? "busy" : this.withinPolicy(schedule) ? schedule.reason : "policy";
  }
  available(execution: StoredExecution): boolean { return execution.state === "succeeded" && existsSync(execution.destination); }

  /**
   * Creates a schedule of `owner`, or saves the next version of an existing
   * one, whose owner stays. A schedule may always be switched off; anything
   * else needs the policy and an owner who may export. `commit` is called once,
   * right before the ledger is written.
   */
  saveSchedule(input: UserScheduleSettings, target: { id: string; expectedVersion: number } | { owner: ScheduleOwner }, commit: () => void): Readonly<StoredSchedule> {
    this.admission();
    const existing = "id" in target ? this.ledger.schedules.find(value => value.id === target.id) : undefined;
    if ("id" in target && !existing) throw new UserBackupError("missing");
    if ("id" in target && existing!.version !== target.expectedVersion) throw new UserBackupError("changed");
    const owner = "owner" in target ? target.owner : existing!.owner;
    if (!existing && this.remaining(owner) === 0) throw new UserBackupError("limit");
    const { projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays } = input;
    const schedule: StoredSchedule = {
      projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays, id: existing?.id ?? randomUUID(), owner, version: (existing?.version ?? 0) + 1,
      restoreGeneration: this.restoreGeneration, nextAt: enabled ? this.now() + intervalSeconds * 1000 : null, suspended: null, reason: null, retention: "idle",
    };
    const switchedOff = !enabled && existing && existing.projectId === projectId && existing.targetId === targetId;
    if (!switchedOff) {
      try { this.validate(schedule); } catch (error) { if (error instanceof Suspension) throw new UserBackupError("owner"); throw error; }
    }
    const schedules = existing ? this.ledger.schedules.map(value => value === existing ? schedule : value) : [...this.ledger.schedules, schedule];
    commit();
    this.save({ ...this.ledger, schedules });
    return schedule;
  }

  /** The file of one succeeded export, whose policy still allows its project and target. */
  artifact(execution: StoredExecution): UserExportArtifact {
    const { projectId, targetId } = execution.configuration;
    if (!this.available(execution)) throw new UserBackupError("missing");
    if (!this.policy.enabled || !this.policy.projects.includes(projectId) || !this.policy.targets.some(value => value.id === targetId)) throw new UserBackupError("policy");
    return this.readArtifact(execution);
  }

  /** Files are recovered only while no backup or shutdown is changing what the records describe. */
  assertRecovery(): void { this.admission(); }

  start(): void { if (this.policy.enabled && !this.closed) this.scheduledTick(); }
  /** Timer work: every tick is its own admitted phase; contention waits for the next second instead of breaking schedules. */
  private scheduledTick(): void {
    void this.backups.admission.detached(() => this.tick()).catch(error => { if (!databaseAdmissionFailure(error)?.retryable) this.broken = true; }).finally(() => this.arm());
  }
  tick(): void {
    if (!this.policy.enabled || this.busy) return;
    for (const schedule of this.ledger.schedules) {
      if (!schedule.enabled || schedule.nextAt === null || schedule.nextAt > this.now()) continue;
      const dueAt = schedule.nextAt;
      schedule.nextAt = this.now() + schedule.intervalSeconds * 1000;
      this.pruneExecutions();
      if (this.ledger.executions.length >= 2048) { schedule.reason = "limit"; this.save(); continue; }
      const executionId = randomUUID();
      const { nextAt, suspended, reason, retention, ...job } = schedule;
      void nextAt; void suspended; void reason; void retention;
      const target = this.policy.targets.find(value => value.id === schedule.targetId);
      const execution: StoredExecution = { executionId, configuration: job, dueAt, deadline: null, state: "queued", reason: null, finishedAt: null,
        destination: target ? join(target.directory, `user-export-${executionId}.json`) : "", hash: null, bytes: 0, binding: null };
      this.ledger.executions.push(execution); this.save();
      try {
        this.validate(schedule); this.admission();
        // The executor runs the export later and detached; it is admitted on its own and decides the owner again.
        this.backups.enqueueExport(ownerKey(schedule.owner), this.policy.queueLimit, async () => { await admitWithRetry(this.backups.admission, () => this.execute(execution), { reserved: true }); }, () => { this.finish(execution, "interrupted", "interrupted"); });
        schedule.reason = null;
      } catch (error) {
        this.refuse(execution, "denied", error);
        schedule.reason = execution.reason;
      }
      this.save();
    }
  }
  /** Bound outcomes while retaining every extant artifact, the last result of each schedule and the recent ones. */
  private pruneExecutions(): void {
    const recent = new Set(this.ledger.executions.slice(-RECENT_EXECUTIONS).map(value => value.executionId));
    const last = new Set(new Map(this.ledger.executions.map(value => [value.configuration.id, value.executionId])).values());
    this.ledger.executions = this.ledger.executions.filter(value => last.has(value.executionId) || recent.has(value.executionId) || value.state === "queued" || value.state === "running"
      || existsSync(value.destination) || this.recovery.protected(value.executionId));
  }
  /** Stop timers first; the owning executor drains or interrupts accepted jobs. */
  close(): void { this.closed = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }

  private async execute(execution: StoredExecution): Promise<void> {
    const job = execution.configuration;
    try {
      this.admission();
      const current = this.ledger.schedules.find(value => value.id === job.id);
      if (!current?.enabled || current.suspended !== null || current.version !== job.version) throw new UserBackupError("changed");
      this.validate(job);
      const deadline = this.now() + this.policy.timeoutSeconds * 1000;
      execution.deadline = deadline; execution.state = "running"; this.save();
      const artifact = { format: 2 as const, source: "user-schedule" as const, owner: job.owner, scope: job.scope, projectId: job.projectId, targetId: job.targetId, scheduleId: job.id, version: job.version, executionId: execution.executionId,
        dueAt: new Date(execution.dueAt).toISOString(), data: this.deps.exportDiscussions(job.projectId, Math.min(this.policy.maxBytes, USER_EXPORT_ARTIFACT_BYTES)) };
      const bytes = Buffer.byteLength(JSON.stringify({ payload: artifact, sha256: recordHash(artifact) }));
      const used = this.ledger.executions.filter(value => sameOwner(value.configuration.owner, job.owner) && value !== execution).reduce((sum, value) => sum + this.recovery.charge(value), 0);
      if (bytes > USER_EXPORT_ARTIFACT_BYTES || used + bytes > this.policy.maxBytes) throw new UserBackupError("limit");
      const parent = privateDirectory(this.target(job)); const disk = statfsSync(parent);
      if (disk.bavail * disk.bsize < bytes + 16 * 1024 ** 2) throw new UserBackupError("limit");
      const staging = join(parent, `.user-export-${execution.executionId}.partial`);
      if (this.now() >= deadline) throw new UserBackupError("limit");
      writeRecord(staging, artifact);
      // The owner may have lost the project since the run began: decided again before the file gets its name.
      this.validate(job); this.admission();
      if (this.now() >= deadline) throw new UserBackupError("limit");
      this.recovery.recordPublication(execution, staging);
      linkSync(staging, execution.destination); syncDirectory(parent);
      rmSync(staging); syncDirectory(parent);
      if (this.now() >= deadline) throw new UserBackupError("limit");
      execution.hash = recordHash(artifact); execution.bytes = bytes;
      this.finish(execution, "succeeded", null);
      if (!this.closed) {
        try { this.retain(current); current.retention = "succeeded"; } catch { current.retention = "failed"; }
        this.save();
      }
    } catch (error) {
      // Preserve uncertain staging/publication evidence for explicit operator recovery.
      this.refuse(execution, "failed", error);
    }
  }
  private retain(schedule: StoredSchedule): void {
    const records = this.ledger.executions.filter(value => value.state === "succeeded" && value.configuration.id === schedule.id && value.configuration.projectId === schedule.projectId
      && value.configuration.targetId === schedule.targetId && value.hash && existsSync(value.destination)).sort((a, b) => b.dueAt - a.dueAt);
    for (const [index, execution] of records.entries()) {
      if (index === 0 || (index < schedule.retainCount && execution.dueAt >= this.now() - schedule.retainDays * 86400_000)) continue;
      this.readArtifact(execution);
      rmSync(execution.destination); syncDirectory(this.target(schedule));
    }
  }
  private readArtifact(execution: StoredExecution): UserExportArtifact {
    if (execution.destination !== join(this.target(execution.configuration), `user-export-${execution.executionId}.json`)) throw new UserBackupError("policy");
    const artifact = readRecord(execution.destination, artifactSchema);
    if (!artifact || !describesExecution(artifact, execution) || (execution.hash !== null && recordHash(artifact) !== execution.hash)) throw new UserBackupError("failed");
    return artifact;
  }

  /** Records a run that did not succeed. A refused owner also stops the version of the schedule that asked for it. */
  private refuse(execution: StoredExecution, state: "denied" | "failed", error: unknown): void {
    if (error instanceof Suspension) {
      const { id, version } = execution.configuration;
      const schedule = this.ledger.schedules.find(value => value.id === id && value.version === version);
      if (schedule) this.suspend(schedule, error.reason);
    }
    this.finish(execution, state, reasonOf(error));
  }
  private suspend(schedule: StoredSchedule, reason: UserScheduleSuspension): void { schedule.suspended = reason; schedule.nextAt = null; }
  private finish(execution: StoredExecution, state: StoredExecution["state"], reason: UserExportReason | null): void { execution.state = state; execution.reason = reason; execution.finishedAt = this.iso(); this.save(); }
  private target(job: UserScheduleSettings): string { const target = this.policy.targets.find(value => value.id === job.targetId); if (!target) throw new UserBackupError("policy"); return target.directory; }
  private iso(): string { return new Date(this.now()).toISOString(); }
  private save(ledger = this.ledger): void { try { writeRecord(this.path, ledger); this.ledger = ledger; } catch (error) { this.broken = true; throw error; } }
  private arm(): void { if (this.closed) return; this.timer = setTimeout(() => this.scheduledTick(), 1000); this.timer.unref(); }
}

function ownerKey(owner: ScheduleOwner): string { return owner.kind === "account" ? `account:${owner.accountId}` : owner.kind; }
function reasonOf(error: unknown): UserExportReason {
  if (error instanceof Suspension) return error.reason;
  if (error instanceof UserBackupError) return error.code === "missing" || error.code === "owner" ? "failed" : error.code;
  if (error instanceof BackupError) return error.code === "backup_limit" ? "limit" : "busy";
  return "failed";
}

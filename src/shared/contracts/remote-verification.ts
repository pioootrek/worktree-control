import { z } from "zod";

/** UTF-8 JSON envelope budget, including escaping. The worker trims its output to it before the durable append. */
export const REMOTE_REPORT_MAX_ENVELOPE_BYTES = 512 * 1024;

/** 2: served as `worker.poll` and `worker.report` of the operations endpoint (D3-12). Version 1 had paths and tokens of its own. */
export const REMOTE_VERIFICATION_PROTOCOL = 2 as const;
export const remoteIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
/** The grammar of a project ID, which is longer than the other identifiers of the protocol. */
export const remoteProjectId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
export const remoteCommitSha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const identifier = remoteIdentifier;
const commitSha = remoteCommitSha;

export const remoteAssignmentSchema = z.object({
  projectId: remoteProjectId, workerId: identifier, commitSha, presetId: identifier,
  requestId: identifier, attemptId: identifier,
}).strict();
export type RemoteAssignment = z.infer<typeof remoteAssignmentSchema>;
export const remoteReportSchema = z.object({
  attemptId: identifier, sequence: z.number().int().min(1).max(8),
  phase: z.enum(["preparing", "running", "succeeded", "failed", "cancelled", "uncertain"]),
  localRunId: identifier,
  executedCommitSha: commitSha.optional(),
  failureKind: z.enum(["setup", "execution"]).optional(),
  errorCode: identifier.optional(),
  presetFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  environmentFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().max(32).nullable().optional(),
  execution: z.object({
    queuedAt: z.string().datetime(), startedAt: z.string().datetime().nullable(), finishedAt: z.string().datetime().nullable(),
    termination: z.string().max(64), cleanup: z.string().max(64),
  }).strict().optional(),
  source: z.object({
    attribution: z.enum(["pending", "observed_match", "changed", "uncertain", "legacy_unknown"]),
    finishCommitSha: commitSha.nullable(),
    queueComparison: z.enum(["match", "changed", "unknown"]),
    executionComparison: z.enum(["match", "changed", "unknown"]),
    reasonCodes: z.array(z.string().max(128)).max(12),
  }).strict().optional(),
  logs: z.array(z.string().max(2000)).max(200).default([]),
}).strict();
export type RemoteWorkerReport = z.infer<typeof remoteReportSchema>;

/** Inputs of `worker.poll` and `worker.report`. `workerId` selects a registration; it authenticates nobody. */
export const remotePollSchema = z.object({ version: z.literal(REMOTE_VERIFICATION_PROTOCOL), workerId: identifier }).strict();
export const remoteReportEnvelopeSchema = remotePollSchema.extend({ report: remoteReportSchema }).strict();
export const remotePollResultSchema = z.object({
  version: z.literal(REMOTE_VERIFICATION_PROTOCOL),
  assignments: z.array(remoteAssignmentSchema).max(1),
  cancellations: z.array(identifier).max(100),
}).strict();
export type RemotePollResult = z.infer<typeof remotePollResultSchema>;
export const remoteReportResultSchema = z.object({
  version: z.literal(REMOTE_VERIFICATION_PROTOCOL), acceptedSequence: z.number().int().min(1).max(8),
}).strict();
export type RemoteReportResult = z.infer<typeof remoteReportResultSchema>;

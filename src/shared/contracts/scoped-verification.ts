import { z } from "zod";

const projectId = z.string().uuid();
const runId = z.string().uuid();
/**
 * Caller arguments for a preset, as separate argv elements. Shape bounds only:
 * the repository's per-preset allowlist decides which flags and values pass.
 * An empty list is refused so that "no arguments" has one representation.
 */
export const testPresetArgsSchema = z.array(z.string().min(1).max(256)).min(1).max(32);
export const scopedTestPresetsSchema = z.object({ projectId }).strict();
export const scopedRunTestSchema = z.object({
  projectId, worktreePath: z.string().min(1).max(4096), presetId: z.string().min(1).max(160),
  args: testPresetArgsSchema.optional(),
  idempotencyKey: z.string().min(1).max(120), reservationId: z.string().uuid().optional(),
  responseMode: z.enum(["full", "compact"]).optional(),
}).strict();
export const scopedTestRunSchema = z.object({ runId, projectId: projectId.optional() }).strict();
/**
 * Arguments of the legacy `wait_for_status_change`, the one definition for the
 * installation and scoped MCP tools and the scoped service. Run target only:
 * a project change is `project.wait` (D3-3c). Strict, so a projectId, alone or
 * beside runId, fails validation before any authorization, waiter or discovery.
 * D3-7 replaces the tool with `test_run.wait`.
 */
export const runStatusWaitSchema = z.object({
  runId, cursor: z.string().min(1).max(128),
  timeoutMs: z.number().int().min(1).max(20_000).optional(),
}).strict();

/** No command, ENV, profile, logs, requester identifiers or queue/capacity metadata. */
export interface ScopedTestRunStatus {
  runId: string;
  projectId: string;
  presetId: string;
  worktreePath: string;
  phase: "queued" | "running" | "passed" | "failed" | "cancelled" | "timed_out" | "interrupted";
  queuedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  errorCode: "test_error" | null;
  source: {
    queuedHead: string | null;
    preflightHead: string | null;
    finishHead: string | null;
    attribution: "pending" | "observed_match" | "changed" | "uncertain" | "legacy_unknown";
    processOutcome: "passed" | "failed" | "cancelled" | "timed_out" | "interrupted" | "unknown" | null;
  };
}

import { z } from "zod";

// The field order is part of the schema 48 fingerprint for historical rows.
// New writes use the registration-based configuration operations.
const projectId = z.string().uuid();
const worktreePath = z.string().min(1).max(4096);
const expectedRevision = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const idempotencyKey = z.string().min(1).max(120);
/** Present only when the caller acts under its own active claim; never inferred. */
const reservationId = z.string().uuid().optional();

const selectScopedEnvironmentProfileSchema = z.strictObject({
  projectId,
  /** Exact existing profile name; never trimmed, created or resolved through a vault. */
  name: z.string().min(1).max(40).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  expectedRevision,
  idempotencyKey,
  reservationId,
});
const setScopedTestPresetTimeoutSchema = z.strictObject({
  projectId,
  worktreePath,
  presetId: z.string().min(1).max(160).regex(/^(node|django|godot):[A-Za-z0-9._:-]+$/),
  /** Null removes the project override. */
  timeoutMs: z.number().int().min(1).max(86_400_000).nullable(),
  expectedRevision,
  idempotencyKey,
  reservationId,
});

export const humanConfigurationMutationSchema = z.discriminatedUnion("operation", [
  selectScopedEnvironmentProfileSchema.extend({ operation: z.literal("select_environment_profile") }).strict(),
  setScopedTestPresetTimeoutSchema.extend({ operation: z.literal("set_test_preset_timeout") }).strict(),
]);

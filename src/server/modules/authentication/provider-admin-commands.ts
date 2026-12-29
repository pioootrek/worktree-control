import { z } from "zod";
import { databaseAdmissionFailure } from "../../database-admission";
import { MAINTENANCE_BACKUP_CATEGORIES } from "../../maintenance-backup-failure";
import { AuthenticationProviderError } from "./provider-runtime";

const text = z.string().min(1).max(1024);
export const providerConfigurationInputSchema = z.object({
  module: z.string().min(1).max(4096), origin: z.string().min(1).max(2048),
  signingSecret: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("generate") }).strict(),
    z.object({ kind: z.literal("preserve") }).strict(),
    z.object({ kind: z.literal("supplied"), value: z.string().min(1).max(512) }).strict(),
  ]),
}).strict();
export type ProviderConfigurationInput = z.infer<typeof providerConfigurationInputSchema>;
const command = z.literal("auth-provider");
/**
 * The protected provider maintenance actions. Owner creation and the human
 * create, list and disable actions are retired (D3-1a): accounts are managed
 * only by the shared account operations. The Knowledge and runtime access
 * list, set and revoke actions are retired (D3-1b, dispositions 11.29 to
 * 11.34): project roles are administered only by role.list, role.grant and
 * role.revoke. The enroll and recover actions are retired (D3-1d): a human
 * account is enrolled and recovered only by account.enroll and
 * account.recover. A body naming a retired action is invalid input like any
 * other unknown action, with no alias to its replacement.
 */
const commandSchema = z.discriminatedUnion("action", [
  z.object({ command, action: z.literal("status"), principalId: text.optional() }).strict(),
  z.object({ command, action: z.literal("configure"), input: providerConfigurationInputSchema }).strict(),
]);
export type ProviderAdminCommand = z.infer<typeof commandSchema>;

const messages = {
  security_fence_owner_running: "Stop the owning controller before protected offline security maintenance.",
  security_fence_establishment_required: "Protected offline security fence establishment is required; use auth fence inspect.",
  security_fence_recovery_required: "Protected offline security recovery is required; use auth fence inspect.",
  security_fence_pending: "Security checkpoint publication is unconfirmed; use protected offline auth fence inspect.",
  security_fence_preflight_changed: "Security preflight changed; inspect again before explicit recovery.",
  security_fence_backup_failed: "The pre-establishment backup failed; nothing was changed. Run auth fence inspect, then establish again.",
  security_fence_rehearsal_failed: "The establishment stopped at its rehearsal on a private copy of the backup; nothing was changed and the backup was kept. Run auth fence inspect, then establish again.",
  security_fence_operator_collision: "A principal already holds the reserved operator ID; it is never converted or replaced. Nothing was changed. Keep the database, its witness and backups; resolve the conflict through a reviewed migration of that principal before establishing or resuming.",
  invalid_input: "Invalid protected provider administration input.",
  recovery_unavailable: "The loaded authentication provider does not support explicit factor recovery.",
  provider_unavailable: "The authentication provider is unavailable.",
  provider_failed: "The authentication provider operation failed; inspect state before another explicit operation.",
  principal_unavailable: "The requested account principal is unavailable.",
  subject_conflict: "The principal has provider enrollment history; enrollment is refused.",
  not_linked: "The principal has no active provider enrollment.",
  invalidation_failed: "The committed change could not notify provider consumers.",
  configuration_missing: "Protected provider configuration is missing. Restore existing material before recovery.",
  configuration_invalid: "Protected provider configuration or its file permissions are invalid.",
  configuration_secret_preservation_required: "Existing signing material must be preserved.",
  configuration_restore_required: "Provider data exists. Restore the protected configuration; new signing material is refused.",
  configuration_write_unconfirmed: "Provider configuration publication was not confirmed. Inspect private status before another explicit operation.",
  provider_configuration_restart_required: "Provider configuration changed. A new controller owner boot is required before account maintenance.",
  maintenance: "Controller provider administration is stopping or in maintenance.",
  disposal_unconfirmed: "Provider cleanup is unconfirmed; ownership is retained. Operator recovery is required.",
  database_busy: "The controller database is busy.",
  database_unavailable: "The controller database is unavailable.",
  database_admission_error: "The provider database lifetime is unavailable.",
  admin_outcome_unknown: "The protected administration outcome is unknown. Inspect state; no operation was replayed.",
} as const;
export type ProviderAdminErrorCode = keyof typeof messages;
/**
 * The uncertain effects an unconfirmed cleanup may carry: the operation it
 * followed may have changed state (a password) without a confirmed outcome.
 * Set only by the offline account provider path; a definite outcome carries none.
 */
export type ProviderAdminUncertainEffect = "unknown" | "cleanup_unconfirmed";
/** Why an establishment's rehearsal stopped, as the fence reports it: bounded and fixed, checked again before it is shown. */
const rehearsalSchema = z.object({
  category: z.string().regex(/^[a-z]{1,32}$/), guidance: z.string().min(1).max(400), scratchRemains: z.boolean(),
  backup: z.string().regex(/^pre-establishment-v\d{1,4}-[0-9a-f-]{36}$/).nullable(),
});
export type ProviderAdminRehearsal = z.infer<typeof rehearsalSchema>;
/** Why a pre-establishment backup failed, and what an establish or resume was doing when it failed: closed lists, checked again before they are shown. */
const backupCategorySchema = z.enum(MAINTENANCE_BACKUP_CATEGORIES);
const maintenanceCategorySchema = z.enum(["transaction", "validation", "handoff", "publication", "capacity", "io", "unknown"]);
export type ProviderAdminBackupCategory = z.infer<typeof backupCategorySchema>;
export type ProviderAdminMaintenanceCategory = z.infer<typeof maintenanceCategorySchema>;
/** An own data property that passes `schema`; an accessor, an inherited property or any other value is no category. */
function category<T>(schema: z.ZodType<T>, error: object, key: string): T | undefined {
  try { return schema.safeParse(Object.getOwnPropertyDescriptor(error, key)?.value).data; } catch { return undefined; }
}
export class ProviderAdminError extends Error {
  /** Only with `security_fence_rehearsal_failed`. */
  rehearsal?: ProviderAdminRehearsal;
  /** Only with `security_fence_backup_failed`. */
  backupCategory?: ProviderAdminBackupCategory;
  /** Only with a fence refusal of an establish or resume, from the publication of its own pending witness on. */
  maintenanceCategory?: ProviderAdminMaintenanceCategory;
  constructor(readonly code: ProviderAdminErrorCode, readonly committed?: true, readonly cleanupConfirmed?: false,
    readonly effect?: ProviderAdminUncertainEffect) {
    super(messages[code]); this.name = "ProviderAdminError";
  }
}
export function parseProviderAdminCommand(value: unknown): ProviderAdminCommand {
  const parsed = commandSchema.safeParse(value);
  if (!parsed.success) throw new ProviderAdminError("invalid_input");
  return parsed.data;
}
/** Only trusted core error types can assert a committed effect or uncertain cleanup. */
export function providerAdminFailure(error: unknown): ProviderAdminError {
  if (error instanceof ProviderAdminError) return error;
  if (error instanceof AuthenticationProviderError) {
    const code = error.code in messages ? error.code as ProviderAdminErrorCode : "provider_failed";
    const failure = new ProviderAdminError(code, error.committed ? true : undefined,
      error.code === "disposal_unconfirmed" ? false : undefined);
    // A fence that waits only for space on the disk has its own fixed advice; the code's would send to a recovery.
    if (code === "security_fence_pending" && (error as { waitsForSpace?: unknown }).waitsForSpace === true) failure.message = error.message;
    if (code === "security_fence_rehearsal_failed") failure.rehearsal = rehearsalSchema.safeParse((error as { rehearsal?: unknown }).rehearsal).data;
    if (code === "security_fence_backup_failed") failure.backupCategory = category(backupCategorySchema, error, "backupCategory");
    if (code === "security_fence_pending" || code === "security_fence_recovery_required") failure.maintenanceCategory = category(maintenanceCategorySchema, error, "maintenanceCategory");
    return failure;
  }
  const admission = databaseAdmissionFailure(error);
  if (admission) return new ProviderAdminError(admission.code);
  return new ProviderAdminError("provider_failed");
}
export function providerAdminErrorBody(error: unknown) {
  const safe = providerAdminFailure(error);
  // Checked here too: a ProviderAdminError passes through `providerAdminFailure` as it came.
  const backupCategory = safe.code === "security_fence_backup_failed" ? category(backupCategorySchema, safe, "backupCategory") : undefined;
  const maintenanceCategory = safe.code === "security_fence_pending" || safe.code === "security_fence_recovery_required"
    ? category(maintenanceCategorySchema, safe, "maintenanceCategory") : undefined;
  return { code: safe.code, error: safe.message, ...(safe.committed ? { committed: true as const } : {}),
    ...(safe.cleanupConfirmed === false ? { cleanupConfirmed: false as const } : {}),
    ...(safe.effect === "unknown" || safe.effect === "cleanup_unconfirmed" ? { effect: safe.effect } : {}),
    ...(backupCategory ? { backupCategory } : {}),
    ...(maintenanceCategory ? { maintenanceCategory } : {}),
    ...(safe.rehearsal ? { rehearsal: { category: safe.rehearsal.category, guidance: safe.rehearsal.guidance,
      ...(safe.rehearsal.scratchRemains ? { scratchRemains: true as const } : {}), ...(safe.rehearsal.backup ? { backup: safe.rehearsal.backup } : {}) } } : {}) };
}

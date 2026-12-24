import type { TranslationKey } from "@/i18n/messages";
import { writeFailureText } from "@/features/configuration/configuration-model";
import type { FailureKind, ReadFailure } from "@/features/projects/project-management-model";
import type { WebExportFailureCode } from "@/shared/contracts/godot-web";

type Text = (key: TranslationKey) => string;

/**
 * Fixed text of the system refusals (D3-8a). Only these released reasons are explained; any other reason falls back
 * to the shared registration and configuration explanations, then to the failure kind alone. Never the controller's text.
 */
const SYSTEM_REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  worktree_busy: "system.reason.worktreeBusy",
  worktree_not_a_directory: "system.reason.worktreeNotDirectory",
  not_a_nextjs_project: "system.reason.notNextProject",
  cache_not_a_directory: "system.reason.cacheNotDirectory",
  cache_directory_changed: "system.reason.cacheChanged",
  storage_scan_active: "system.reason.scanActive",
  server_active: "system.reason.serverActive",
  worktree_claimed: "system.reason.worktreeClaimed",
  cache_removal_failed: "system.reason.cacheRemovalFailed",
  cache_unreadable: "system.reason.cacheUnreadable",
  not_godot_web: "system.reason.notGodotWeb",
  preview_not_running: "system.reason.previewNotRunning",
  missing_project_godot: "system.reason.godotProject",
  missing_export_presets: "system.reason.exportPresets",
  export_preset_not_found: "system.reason.exportPresets",
  export_preset_not_web: "system.reason.exportPresets",
  godot_executable_unavailable: "system.reason.godotExecutable",
  export_script_unavailable: "system.reason.exportScript",
  output_directory_invalid: "system.reason.outputDirectory",
});

export function systemWriteFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, t: Text): string {
  if (reason !== null && Object.prototype.hasOwnProperty.call(SYSTEM_REASON_KEYS, reason)) {
    return `${writeFailureText(kind, null, t)} ${t(SYSTEM_REASON_KEYS[reason]!)}`;
  }
  return writeFailureText(kind, reason, t);
}

const READ_KEYS: Readonly<Record<ReadFailure, TranslationKey>> = Object.freeze({
  access: "system.read.access",
  busy: "system.read.busy",
  unavailable: "system.read.unavailable",
  failed: "system.read.failed",
});

/** The refusals of a directory listing, which say more than their kind. */
const READ_REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  directory_not_found: "system.read.directoryNotFound",
  directory_not_readable: "system.read.directoryNotFound",
  directory_not_allowed: "system.read.directoryNotAllowed",
});

/** What a failed system read says, in fixed text. */
export const systemReadFailureText = (failure: ReadFailure, reason: string | null, t: Text): string =>
  t(reason !== null && Object.prototype.hasOwnProperty.call(READ_REASON_KEYS, reason) ? READ_REASON_KEYS[reason]! : READ_KEYS[failure]);

/** What a write on a registration addresses, with the registry's mapping version as its expectation when known. */
export const registrationTarget = (registrationId: string, mappingVersion: number | null) =>
  ({ registrationId, ...(mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion }) });

const EXPORT_FAILURES: ReadonlySet<string> = new Set<WebExportFailureCode>([
  "configuration_invalid", "queue_rejected", "export_failed", "export_timed_out", "export_cancelled", "superseded", "output_invalid", "publication_failed",
]);

/** What a failed Godot Web export says, by its code alone. */
export const webExportFailureText = (code: string, t: Text): string =>
  t(EXPORT_FAILURES.has(code) ? `webExport.failure.${code as WebExportFailureCode}` : "webExport.failure.other");

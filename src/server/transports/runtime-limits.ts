import { parseTestRunInput } from "@/shared/contracts/test-run-operations";
import { runtimeMutationIds } from "@/shared/contracts/runtime-operations";
import { isProjectTransferId } from "@/shared/contracts/project-transfer";

// A page of 100 registrations carrying 120 timestamped samples each can
// exceed the ordinary 256 KiB. Only this read takes the additional allowance.
export const RUNTIME_METRICS_RESPONSE_BYTES = 1024 * 1024;

// A launch can spend 45 seconds in readiness alone. Only lifecycle writes
// receive this extension, after their body has been read and classified.
// Removing a large build cache can take as long.
export const RUNTIME_EFFECT_EXTENSION_MS = 60_000;
// A transfer moves up to 64 MiB of project data and a gigabyte of attachment
// objects, each read, hashed, written and synced. This allows for about 2 MiB/s.
export const PROJECT_TRANSFER_EXTENSION_MS = 600_000;
// A preview and a restore check a whole copy of the installation first: every
// file is read and hashed, and the database is opened. The operator's
// `--backup-timeout-seconds`, at most an hour, is the bound; this is above it.
export const BACKUP_VERIFICATION_EXTENSION_MS = 3_660_000;
// A stop waits for the job owner's bounded cleanup. Invalid requests keep the
// ordinary deadline and go through the runner's normal input refusal.
export function runtimeExtensionMs(id: string, input?: unknown): number {
  if (id === "test_run.admin_stop") {
    try { return parseTestRunInput(id, input).waitMs; } catch { return 0; }
  }
  if (isProjectTransferId(id)) return PROJECT_TRANSFER_EXTENSION_MS;
  if (id === "backup.preview" || id === "backup.restore") return BACKUP_VERIFICATION_EXTENSION_MS;
  return id === "storage.cache_delete" || runtimeMutationIds.some(operation => operation === id) ? RUNTIME_EFFECT_EXTENSION_MS : 0;
}

// A preset accepts 32 separate arguments of up to 256 code units each.
// Their JSON encoding and the worktree path can exceed the unix 16 KiB limit.
export const TEST_ARGUMENT_BODY_BYTES = 64 * 1024;

export { SqliteStateStore } from "./sqlite-state-store";
export { verifyBackupSnapshot } from "./verify-backup-snapshot";
export { OwnedSqliteDatabase, acquireDatabaseOwnership } from "./owned-database";
export { inspectSchema, snapshotAttachments, SUPPORTED_SCHEMA_VERSION } from "./schema-inspection";
export { intermediateSource } from "./migration-registry";
export { hashFile, parseManifest, readBoundedJson, parseBoundedJsonBytes, syncTree, validateBackup, validateBackupFiles, ensureStagingCapacity, backupCheckUnfinished, stageVerifiedBackup, BACKUP_LIMITS, sha256Schema, type ControllerBackupManifest } from "./backup-validation";
export { getOwnedRestoreStatus, prepareOwnedRestore, recoverOwnedRestore, restoreActorSchema, restoreRoot, type RestoreActor } from "./restore-recovery";
export { BACKUP_RECORD_LIMIT, FINISHED_RESTORE_HANDOFF_STATES, parseBackupRecord, recordHash, restoreHandoffSchema, storedPrincipalKey, type RestoreHandoff } from "./restore-handoff-record";
export { openRemoteRecoveryInspection } from "./remote-connection-inspection";

export { OWNER_CONTINUITY_GUIDANCE, SecurityFence, SecurityFenceBackupError, SecurityFenceError, SecurityFenceOwnerContinuityError, SecurityFenceOwnerContinuityOpeningError, SecurityFenceRehearsalError, securityRecoveryBoundary, type FenceObserver } from "./security-fence";
export { loadOperationKey, OperationKeyError, operationKeyPath } from "./operation-fingerprint-key";
export { OPERATION_IDEMPOTENCY_LIMITS, type OperationIdempotencyRepair } from "./operation-idempotency-queries";
export { establishSqliteSecurityFence, maintainSqliteSecurityFence, type SecurityMaintenanceCommand, type SecurityMaintenanceResult } from "./security-maintenance";
export type { MaintenanceBackup, MaintenanceBackupSource } from "./backup-binding";
export { applySqliteUpgrade, inspectSqliteProjectIds, inspectSqliteUpgrade, type ProjectIdInspection, type ProjectIdInspectionRequest, type UpgradeApplyResult, type UpgradeInspection, type UpgradeStatus } from "./upgrade-maintenance";
export {
  applySqliteProjectIdRepair, inspectSqliteProjectIdImports, inspectSqliteProjectIdRepair,
  type ProjectIdImportsInspection, type ProjectIdImportsRequest, type ProjectIdRepairInspection, type ProjectIdRepairResult, type ProjectIdRepairSchedules,
} from "./project-id-repair-maintenance";
export { OPERATOR_COLLISION_NEXT_STEP, OWNER_CONTINUITY_NEXT_STEP, OWNER_CONTINUITY_OPENING_GUIDANCE, UpgradeError, UpgradeOwnerContinuityOpeningError, UPGRADE_PLAN_LIMITS, type UpgradeErrorCode, type UpgradeFindings, type UpgradeNextStep, type UpgradeState } from "./upgrade-contract";

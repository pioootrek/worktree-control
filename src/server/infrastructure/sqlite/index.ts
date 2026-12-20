export { SqliteStateStore } from "./sqlite-state-store";
export { verifyBackupSnapshot } from "./verify-backup-snapshot";
export { OwnedSqliteDatabase, acquireDatabaseOwnership } from "./owned-database";
export { inspectSchema, snapshotAttachments, SUPPORTED_SCHEMA_VERSION } from "./schema-inspection";
export { hashFile, parseManifest, readBoundedJson, syncTree, validateBackup, validateBackupFiles, ensureStagingCapacity, stageVerifiedBackup, BACKUP_LIMITS, sha256Schema, type ControllerBackupManifest } from "./backup-validation";
export { getOwnedRestoreStatus, prepareOwnedRestore, recoverOwnedRestore, restoreActorSchema, restoreRoot, type RestoreActor } from "./restore-recovery";
export { BACKUP_RECORD_LIMIT, FINISHED_RESTORE_HANDOFF_STATES, parseBackupRecord, recordHash, restoreHandoffSchema, type RestoreHandoff } from "./restore-handoff-record";
export { openRemoteRecoveryInspection } from "./remote-connection-inspection";

export { OWNER_CONTINUITY_GUIDANCE, SecurityFence, SecurityFenceBackupError, SecurityFenceError, SecurityFenceOwnerContinuityError, SecurityFenceOwnerContinuityOpeningError, securityRecoveryBoundary } from "./security-fence";
export { loadOperationKey, OperationKeyError, operationKeyPath } from "./operation-fingerprint-key";
export { OPERATION_IDEMPOTENCY_LIMITS, type OperationIdempotencyRepair } from "./operation-idempotency-queries";
export { COORDINATION_FIRST_USE_MS, COORDINATION_LIMITS } from "./coordination-session-queries";
export { establishSqliteSecurityFence, maintainSqliteSecurityFence, type SecurityMaintenanceCommand, type SecurityMaintenanceResult } from "./security-maintenance";
export type { MaintenanceBackup, MaintenanceBackupSource } from "./backup-binding";
export { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeApplyResult, type UpgradeInspection, type UpgradeStatus } from "./upgrade-maintenance";
export { OPERATOR_COLLISION_NEXT_STEP, OWNER_CONTINUITY_NEXT_STEP, OWNER_CONTINUITY_OPENING_GUIDANCE, UpgradeError, UpgradeOwnerContinuityOpeningError, UPGRADE_PLAN_LIMITS, type UpgradeErrorCode, type UpgradeFindings, type UpgradeNextStep, type UpgradeState } from "./upgrade-contract";

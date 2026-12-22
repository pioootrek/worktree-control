import type { TestRunAdministrationAuditEntry, TestRunAdministrationRecord } from "@/server/modules/verification";
import { SecurityFence } from "./security-fence";
import { SCOPED_TEST_PRESET_OVERRIDE_LIMIT } from "@/shared/contracts/scoped-configuration";
import { HumanConfigurationQueries } from "./human-configuration-queries";
import type { HumanConfigurationIntent, HumanConfigurationCommit } from "@/server/modules/environments";
import type { ScopedConfigurationReceipt } from "@/shared/contracts/scoped-configuration";
import { RuntimeAccessDenied, ScopedRuntimeError } from "@/server/modules/runtime";
import { HumanRuntimeQueries } from "./human-runtime-queries";
import { RuntimeMembershipQueries } from "./runtime-membership-queries";
import type { TestRunRequester, HumanTestRunRequester, VerificationRequester } from "@/server/state-store";
import { HumanAccountQueries } from "./human-account-queries";
import { AccountAdministrationQueries, type AccountAuditAuthor, type AccountDisableChange, type AccountTokenIssue, type AccountTokenRevocation } from "./account-administration-queries";
import { RoleAdministrationQueries, type RoleChange } from "./role-administration-queries";
import { CoordinationSessionQueries, type CoordinationRow, type CoordinationSessionPort } from "./coordination-session-queries";
import { ClaimSlotQueries, type ClaimCheckInput, type ClaimSwitchInput, type ClaimAcquireInput, type ClaimForceReleaseInput, type ClaimReleaseInput, type ClaimRenewInput, type ClaimSlotPort } from "./claim-slot-queries";
import type { KnowledgeRoleBinding, KnowledgePermission } from "@/shared/contracts/authorization";
import { DevVaultQueries } from "./dev-vault-queries";
import type { DevVaultStore } from "@/server/modules/dev-vault";
import { RemoteConnectionQueries } from "./remote-connection-queries";
import type { RemoteConnectionStore } from "@/server/modules/remote-verification";
import { TestHistoryQueries } from "./test-history-queries";
import { snapshotAttachments } from "./schema-inspection";
import type { KnowledgeTaskPage, KnowledgeReplyPage, KnowledgeRelationDestination } from "@/shared/contracts/knowledge";
import type { KnowledgeMemory, KnowledgeSearchHit, KnowledgeSearchOptions } from "@/shared/contracts/knowledge-memory";
import type { KnowledgeAttachmentLimits, KnowledgeAttachment } from "@/shared/contracts/knowledge-attachments";
import type { KnowledgeFilters, KnowledgeProjectSummary } from "@/shared/contracts/knowledge";
import { ReservationError, type PendingTestRun, type ProjectGodotWebUpdate, type ProjectRegistration, type ReservationBinding, type ReservationRequest, type ScopedConfigurationCommit, type ScopedConfigurationCommitResult, type StateStore, type TestRunStatusRecord, type WorktreeStorageSample } from "@/server/state-store";
import type { Project, Reservation, ServerCapacitySettings, TestEnvironmentProfile, TestQueueSettings, TestRun, TestRunPhase, WorktreeStorageSnapshot } from "@/shared/contracts";
import type {
  RemotePrincipal,
  RemotePrincipalProjectGrant,
  RemoteProjectIdentity,
  RemoteVerificationAttempt,
  RemoteVerificationAttemptStore,
  RemoteVerificationProvisioningStore,
  RemoteVerificationRequest,
  RemoteVerificationRequestPhase,
  RemoteVerificationStore,
  RemoteWorkerProjectGrant,
  RemoteWorkerRegistration,
} from "@/server/modules/remote-verification";
import type {
  CredentialAuthenticationRecord,
  IdentityStore,
  KnowledgeProject,
  KnowledgeProjectGrant,
  KnowledgeProjectRuntimeLink,
  Principal,
  PrincipalCredential,
  RuntimeAccessStore,
} from "@/server/modules/identity";
import { isKnowledgeProjectId, OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/server/modules/identity";
import type { RuntimeCredentialScope, RuntimeDelegation } from "@/shared/contracts/runtime-access";
import { RuntimeAccessQueries } from "./runtime-access-queries";
import { AccountProtection, recoverIssuedSessions, validateSessionRowPolicy, type AuthenticationPolicy, type AuthenticationProviderStorage, type AuthenticationStore, type SessionRowPolicy } from "@/server/modules/authentication";
import { ExclusiveSqliteConnection, type AdmissionSnapshot, type ExclusiveConnectionOptions } from "./exclusive-connection";
import type { DatabaseAdmission } from "@/server/database-admission";
import type { ControllerLock } from "@/server/controller-lock";
import { AuthenticationProviderQueries } from "./authentication-provider-queries";
import { AuthenticationProtectionQueries } from "./authentication-protection-queries";
import { AuthenticationSessionIssuanceQueries } from "./authentication-session-issuance-queries";
import { AUTHENTICATION_PROVIDER_STORAGE_REVISION } from "./authentication-provider-migration";
import type { HubImportBatch, HubImportExecutionStore, HubImportMapping, HubImportWriteGuard, NewHubImportBatch, KnowledgeHistoryEntry, KnowledgeMutationContext, KnowledgeMutationResult, KnowledgePage, KnowledgeProjectSnapshot, KnowledgeRelation, KnowledgeReply, KnowledgeRuntimeLinkResult, KnowledgeStore, KnowledgeTask, KnowledgeThread } from "@/server/modules/knowledge";
import { KnowledgeError, publishKnowledgeAttachment, DEFAULT_ATTACHMENT_LIMITS, assertAttachmentCapacity, HUB_IMPORT_OPERATOR_METHOD } from "@/server/modules/knowledge";
import type Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { configureDurability, assertDurability } from "./database-validation";
import { OwnedSqliteDatabase, type DatabaseProvenance } from "./owned-database";
import { IdentityQueries } from "./identity-queries";
import { MachineCredentialQueries } from "./machine-credential-queries";
import { AccountGrantsQueries } from "./account-grants-queries";
import { OperationIdempotencyQueries } from "./operation-idempotency-queries";
import { ProjectCatalogQueries, ProjectDirectoryQueries, type KnowledgeRecordKind, type ProjectId, type RegistrationId } from "./project-directory-queries";
import { KnowledgeQueries } from "./knowledge-queries";
import { KnowledgeThreadWriterQueries } from "./knowledge-thread-writer";
import { ProjectCreationQueries, type NewRegistration } from "./project-creation-queries";
import { RegistrationTransitionQueries } from "./registration-transition-queries";
import type { KnowledgeTaskStateView, TaskCurrentState } from "@/shared/contracts/knowledge-task-state";
import type { TaskStateFacts } from "@/server/modules/knowledge";
import { mapProject, type ProjectRow } from "./project-mapping";
import { equalBinding, equalHash, mapReservation, type ReservationRow } from "./reservation-mapping";
import { AuthenticationQueries } from "./authentication-queries";
import { RemoteVerificationQueries } from "./remote-verification-queries";
import { StorageQueries } from "./storage-queries";
import { TestRunQueries } from "./test-run-queries";

export class SqliteStateStore implements StateStore, AuthenticationStore, IdentityStore, RuntimeAccessStore, KnowledgeStore, HubImportExecutionStore, RemoteVerificationStore, RemoteVerificationAttemptStore, RemoteVerificationProvisioningStore {
  private readonly database: Database.Database;
  private readonly testRuns: TestRunQueries;
  private readonly storage: StorageQueries;
  private readonly remoteVerification: RemoteVerificationQueries;
  readonly remoteConnection: RemoteConnectionStore;
  readonly devVault: DevVaultStore;
  private readonly identity: IdentityQueries;
  private readonly runtimeAccess: RuntimeAccessQueries;
  private readonly authentication: AuthenticationQueries;
  private readonly knowledge: KnowledgeQueries;

  private readonly ownedDatabase: OwnedSqliteDatabase;
  /** Every query module receives `connection.core`; the raw handle stays here. */
  private readonly connection: ExclusiveSqliteConnection;
  private readonly securityFence: SecurityFence;
  private sessionRecovery: Promise<void> | undefined;
  private sessionsRecovered = false;

  /**
   * Opens the store on an ordinary opening: a database the ordinary admission
   * check admitted (`OwnedSqliteDatabase` with `ordinary: true`, which this
   * constructor creates when `inspected` is omitted). Any other owner is
   * refused before writes are enabled. The schema transaction then runs at the
   * owner's target (the supported version unless a test opened the owner at a
   * lower one). An admitted existing database is at that target with a complete
   * upgrade marker, so no step applies: every recorded step returns at once and
   * only the bootstrap's idempotent statements run (`CREATE ... IF NOT EXISTS`,
   * `INSERT OR IGNORE` of migration 1), which restore a lost bootstrap index such
   * as `test_runs_actor_idempotency` and write no row a fence trigger covers. A
   * fresh database is created; its initialization marker is removed only after
   * the fence published its witness.
   */
  constructor(databasePath: string, inspected?: OwnedSqliteDatabase, connectionOptions?: ExclusiveConnectionOptions) {
    this.ownedDatabase = inspected ?? new OwnedSqliteDatabase(databasePath, true, undefined, { ordinary: true });
    try {
      if (!this.ownedDatabase.admitted) throw new Error("The store opens only a database admitted by an ordinary opening.");
      const { fresh } = this.ownedDatabase.inspection, target = this.ownedDatabase.target;
      const writable = this.ownedDatabase.enableWrites();
      configureDurability(writable);
      initializeSchema(writable, fresh, database => { inspectSchema(database, target); }, { target });
      assertDurability(writable);
      // Query modules register functions while being built; strict admission starts once they exist.
      this.securityFence=SecurityFence.attach(this.ownedDatabase.canonicalPath, writable, fresh);
      this.ownedDatabase.completeInitialization();
      this.connection = new ExclusiveSqliteConnection(writable, { ...connectionOptions, admission: "compatible" }, this.securityFence);
      this.database = this.connection.core;
      this.testRuns = new TestRunQueries(this.database);
      this.storage = new StorageQueries(this.database);
      this.remoteVerification = new RemoteVerificationQueries(this.database);
      this.remoteConnection = new RemoteConnectionQueries(this.database);
      this.devVault = new DevVaultQueries(this.database);
      this.identity = new IdentityQueries(this.database);
      this.runtimeAccess = new RuntimeAccessQueries(this.database);
      this.authentication = new AuthenticationQueries(this.database);
      this.knowledge = new KnowledgeQueries(this.database);
      if (connectionOptions?.admission === "strict") this.connection.requireAdmission();
    } catch (error) {
      this.ownedDatabase.close();
      throw error;
    }
  }

  /**
   * The ordinary opening of a real controller or offline entry point that
   * holds the controller lock: like `new SqliteStateStore(path)`, and in
   * addition, under that lock and the database owner lock, startup recovery
   * may confirm an ordinary prepared E1 that committed before the admission
   * check (see `OwnedSqliteDatabase`). A store opened without the lock never
   * recovers anything.
   */
  static open(databasePath: string, controllerLock: ControllerLock, connectionOptions?: ExclusiveConnectionOptions): SqliteStateStore {
    return new SqliteStateStore(databasePath, new OwnedSqliteDatabase(databasePath, true, undefined, { ordinary: true, recovery: { controllerLock } }), connectionOptions);
  }

  /** Core admission on the single connection gate; see `DatabaseAdmission`. */
  get admission(): DatabaseAdmission {
    const connection = this.connection;
    return {
      run: (operation, options) => connection.runCore(operation, options),
      detached: (operation, options) => connection.runDetached(operation, options),
      tryRun: operation => connection.tryCore(operation),
      outside: operation => connection.outside(operation),
      idle: (operation, options) => connection.idle(operation, options),
    };
  }

  /** Refuses unadmitted core SQL from now on, even while the connection is idle. */
  requireAdmission(): void { this.connection.requireAdmission(); }

  admissionSnapshot(): AdmissionSnapshot { return this.connection.snapshot(); }

  /**
   * Orderly close: provider admission ends, accepted core work, backups and
   * provider executions (including ones whose public promise timed out) must
   * settle within `timeoutMs`, then SQLite closes and ownership is released.
   * When that cannot be confirmed, the connection and ownership lock stay held
   * and the call can be retried; nothing reports a completed shutdown.
   */
  async closeAfterDrain(timeoutMs = 10_000): Promise<void> {
    this.connection.beginDrain();
    if (!await this.connection.drain(timeoutMs)) {
      throw new Error("Database work did not settle before shutdown; ownership is retained.");
    }
    this.close();
  }

  backupEstimateBytes(): number {
    return Number(this.database.pragma("page_count", { simple: true })) * Number(this.database.pragma("page_size", { simple: true }))
      + snapshotAttachments(this.database).reduce((sum, entry) => sum + entry.size, 0);
  }
  backup(destination: string, options?: { progress: () => number }): Promise<void> { return this.database.backup(destination, options).then(() => undefined); }
  schemaVersion(): number { return (this.database.prepare("SELECT max(version) version FROM schema_migrations").get() as { version: number }).version; }

  private mapHubImportBatch(row: Record<string, unknown>): HubImportBatch {
    return {
      id: String(row.id), planId: String(row.plan_id), planHash: String(row.plan_hash), sourceId: String(row.source_id), sourceRepository: String(row.source_repository),
      sourceCommit: String(row.source_commit), targetProjectId: String(row.target_project_id), targetProjectName: String(row.target_project_name),
      expectedTargetRevision: row.expected_target_revision === null ? null : Number(row.expected_target_revision),
      actorPrincipalId: String(row.actor_principal_id), authenticationMethod: row.authentication_method as HubImportBatch["authenticationMethod"],
      status: row.status as HubImportBatch["status"], cursor: Number(row.cursor),
      totalItems: Number(row.total_items), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      publishedAt: row.published_at === null ? null : String(row.published_at), error: row.error === null ? null : String(row.error),
    };
  }

  findHubImport(input: Parameters<HubImportExecutionStore["findHubImport"]>[0]): HubImportBatch | null {
    const row = this.database.prepare("SELECT * FROM knowledge_import_batches WHERE id = ? OR (source_id = ? AND source_commit = ? AND plan_hash = ? AND target_project_id = ?)")
      .get(input.id, input.sourceId, input.sourceCommit, input.planHash, input.targetProjectId) as Record<string, unknown> | undefined;
    return row ? this.mapHubImportBatch(row) : null;
  }

  beginHubImport(input: NewHubImportBatch, now: string, guard?: HubImportWriteGuard): HubImportBatch {
    return this.database.transaction(() => {
      guard?.();
      const existing = this.findHubImport(input);
      if (existing) return existing;
      // A new batch only for a target ID inside the contract's grammar, checked before any write; stored batches stay as they are.
      if (!isKnowledgeProjectId(input.targetProjectId)) throw new KnowledgeError("invalid_request", "Import target project ID is outside the project ID grammar.");
      const target=this.database.prepare("SELECT name,revision FROM knowledge_projects WHERE id = ?").get(input.targetProjectId) as {name:string;revision:number}|undefined;
      if(input.expectedTargetRevision===null ? Boolean(target) : !target||target.revision!==input.expectedTargetRevision||target.name!==input.targetProjectName) throw new KnowledgeError("revision_conflict", "Import target revision or identity changed.");
      this.database.prepare(`INSERT INTO knowledge_import_batches
        (id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,expected_target_revision,actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?, 'staging',0,?,?,?)`).run(input.id,input.planId,input.planHash,input.sourceId,input.sourceRepository,input.sourceCommit,input.targetProjectId,input.targetProjectName,input.expectedTargetRevision,input.actorPrincipalId,input.authenticationMethod,input.totalItems,now,now);
      return this.getHubImport(input.id)!;
    }).immediate();
  }

  getHubImport(batchId: string): HubImportBatch | null {
    const row = this.database.prepare("SELECT * FROM knowledge_import_batches WHERE id = ?").get(batchId) as Record<string, unknown> | undefined;
    return row ? this.mapHubImportBatch(row) : null;
  }

  resetHubImport(batchId: string, expectedTargetRevision: number | null, now: string, guard?: HubImportWriteGuard): HubImportBatch {
    return this.database.transaction(()=>{
      guard?.();
      const batch=this.getHubImport(batchId);if(!batch) throw new KnowledgeError("not_found","Import batch not found.");
      if(batch.status!=="failed") throw new KnowledgeError("revision_conflict","Only a failed import batch can be reset.");
      const target=this.database.prepare("SELECT name,revision FROM knowledge_projects WHERE id = ?").get(batch.targetProjectId) as {name:string;revision:number}|undefined;
      if(expectedTargetRevision===null ? Boolean(target) : !target||target.revision!==expectedTargetRevision||target.name!==batch.targetProjectName) throw new KnowledgeError("revision_conflict", "Import target revision or identity changed.");
      this.database.prepare("DELETE FROM knowledge_import_staging WHERE batch_id=?").run(batchId);
      this.database.prepare("UPDATE knowledge_import_batches SET expected_target_revision=?,status='staging',cursor=0,error=NULL,published_at=NULL,updated_at=? WHERE id=? AND status='failed'").run(expectedTargetRevision,now,batchId);
      return this.getHubImport(batchId)!;
    }).immediate();
  }

  stageHubImportChunk(batchId: string, expectedCursor: number, mappings: HubImportMapping[], now: string, guard?: HubImportWriteGuard): HubImportBatch {
    return this.database.transaction(() => {
      guard?.();
      const batch=this.getHubImport(batchId); if(!batch||batch.status!=="staging"||batch.cursor!==expectedCursor) throw new KnowledgeError("revision_conflict","Import cursor changed.");
      if(expectedCursor+mappings.length>batch.totalItems) throw new KnowledgeError("invalid_request","Import chunk exceeds its plan.");
      const statement=this.database.prepare("INSERT INTO knowledge_import_staging(batch_id,ordinal,mapping_json) VALUES (?,?,?)");
      mappings.forEach((mapping,index)=>statement.run(batchId,expectedCursor+index,JSON.stringify(mapping)));
      this.database.prepare("UPDATE knowledge_import_batches SET cursor = ?, updated_at = ? WHERE id = ?").run(expectedCursor+mappings.length,now,batchId);
      return this.getHubImport(batchId)!;
    }).immediate();
  }

  publishHubImport(batchId: string, now: string, attachmentDirectory?: string, limits: KnowledgeAttachmentLimits = DEFAULT_ATTACHMENT_LIMITS, guard?: HubImportWriteGuard): HubImportBatch {
    // A guard refusal (a lost offline lock) is not a publication failure: it records nothing and leaves the batch staging.
    let refused: unknown;
    const admit = () => { if (!guard) return; try { guard(); } catch (cause) { refused = cause; throw cause; } };
    try{return this.database.transaction(() => {
      admit();
      const batch=this.getHubImport(batchId); if(!batch) throw new KnowledgeError("not_found","Import batch not found.");
      if(this.identity.getPrincipal(batch.actorPrincipalId)?.kind === "human") throw new KnowledgeError("invalid_request", "Human imports are unavailable.");
      // The reserved operator authors only with the offline lock method, and only while its stored row is the active operator.
      const operatorAuthor=batch.actorPrincipalId===OPERATOR_PRINCIPAL_ID;
      if(operatorAuthor!==(batch.authenticationMethod===HUB_IMPORT_OPERATOR_METHOD)) throw new KnowledgeError("invalid_request","Import batch author and method do not match.");
      if(operatorAuthor){const row=this.database.prepare("SELECT kind,status FROM remote_principals WHERE id=?").get(OPERATOR_PRINCIPAL_ID) as {kind:string;status:string}|undefined;
        if(row?.kind!==OPERATOR_PRINCIPAL_KIND||row.status!=="active") throw new KnowledgeError("invalid_request","The reserved operator author is unavailable.");}
      if(batch.status==="published") return batch;
      if(batch.status!=="staging"||batch.cursor!==batch.totalItems) throw new KnowledgeError("revision_conflict","Import batch is incomplete.");
      const target=this.database.prepare("SELECT name,revision FROM knowledge_projects WHERE id = ?").get(batch.targetProjectId) as {name:string;revision:number}|undefined;
      if(batch.expectedTargetRevision===null ? Boolean(target) : !target||target.revision!==batch.expectedTargetRevision||target.name!==batch.targetProjectName) throw new KnowledgeError("revision_conflict","Import target changed before publication.");
      const staged=this.database.prepare("SELECT mapping_json FROM knowledge_import_staging WHERE batch_id = ? AND ordinal = ?");
      const readMapping=(ordinal:number)=>{const row=staged.get(batchId,ordinal) as {mapping_json:string}|undefined;if(!row) throw new KnowledgeError("invalid_request","Import staging is incomplete.");return JSON.parse(row.mapping_json) as HubImportMapping;};
      const mappings:HubImportMapping[]=[];
      for(let ordinal=0;ordinal<batch.totalItems;ordinal++){const parsed=readMapping(ordinal);const {originalPayload,...metadata}=parsed;void originalPayload;mappings.push(metadata);}
      const stagedCount=(this.database.prepare("SELECT count(*) count FROM knowledge_import_staging WHERE batch_id=?").get(batchId) as {count:number}).count;
      if(stagedCount!==batch.totalItems) throw new KnowledgeError("invalid_request","Import staging is incomplete.");
      if(batch.expectedTargetRevision===null&&!isKnowledgeProjectId(batch.targetProjectId)) throw new KnowledgeError("invalid_request","Import target project ID is outside the project ID grammar.");
      if(batch.expectedTargetRevision===null){this.database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES (?,?,'active',1,?,?)").run(batch.targetProjectId,batch.targetProjectName,now,now);
        // Historical authors receive their legacy grant; the reserved operator is provenance only and receives none.
        if(!operatorAuthor) this.database.prepare("INSERT INTO knowledge_project_grants(principal_id,project_id,permissions_json,revoked_at) VALUES (?,?,?,NULL)").run(batch.actorPrincipalId,batch.targetProjectId,JSON.stringify(["attachments:read","attachments:write","knowledge:approve","knowledge:export","knowledge:import","knowledge:read","knowledge:write"]));
      }else this.database.prepare("UPDATE knowledge_projects SET revision=revision+1,updated_at=? WHERE id=? AND revision=?").run(now,batch.targetProjectId,batch.expectedTargetRevision);
      const stable=(kind:string,mapping:HubImportMapping)=>createHash("sha256").update(`${batch.targetProjectId}\0${batch.sourceId}\0${mapping.sourcePath}\0${kind}`).digest("hex").slice(0,32);
      // Evaluate the final logical records, including replaced imports, under the publication transaction.
      const incomingAttachments = mappings.filter(mapping => mapping.targetKind === "attachment");
      let replacedBytes = 0, replacedFiles = 0;
      for (const mapping of incomingAttachments) {
        const previous = this.database.prepare("SELECT size FROM knowledge_attachments WHERE project_id=? AND id=?").get(batch.targetProjectId, stable("attachment", mapping)) as { size: number } | undefined;
        if (previous) { replacedBytes += previous.size; replacedFiles++; }
      }
      assertAttachmentCapacity(limits, { bytes: this.attachmentBytesForProject(batch.targetProjectId) - replacedBytes, files: this.attachmentCountForProject(batch.targetProjectId) - replacedFiles },
        { bytes: incomingAttachments.reduce((sum, mapping) => sum + mapping.size, 0), files: incomingAttachments.length }, incomingAttachments.map(mapping => ({ filename: mapping.sourcePath, size: mapping.size })));
      const assertImportTargetUnmodified=(mapping:HubImportMapping,targetKind:"task"|"memory",targetId:string,provenanceKind:string=targetKind)=>{
        const sourceId=stable("source",mapping),table=targetKind==="task"?"knowledge_tasks":"knowledge_memories";
        const current=this.database.prepare(`SELECT revision FROM ${table} WHERE id = ? AND project_id = ?`).get(targetId,batch.targetProjectId) as {revision:number}|undefined;
        const previous=this.database.prepare("SELECT target_kind,target_id,target_revision FROM knowledge_import_sources WHERE id = ? AND project_id = ?").get(sourceId,batch.targetProjectId) as {target_kind:string|null;target_id:string|null;target_revision:number|null}|undefined;
        if(!current) return;
        if(!previous||previous.target_kind!==provenanceKind||previous.target_id!==targetId||previous.target_revision!==current.revision) throw new KnowledgeError("revision_conflict",`Locally changed imported ${targetKind} blocks publication: ${mapping.sourcePath}`);
      };
      const text=(value:unknown,fallback:string,max=65536,label="Imported text")=>{const result=typeof value==="string"&&value.trim()?value.trim():fallback;if(result.length>max) throw new KnowledgeError("limit_exceeded",`${label} exceeds ${max} characters.`);return result;};
      const list=(value:unknown)=>Array.isArray(value)?value.filter(item=>typeof item==="string").join("\n"):"";
      const completionSummary=(value:unknown,sourcePath:string)=>{
        let result:string;
        if(typeof value==="string") result=value.trim()||`[Imported completion summary is empty: ${sourcePath}]`;
        else if(Array.isArray(value)) result=value.length
          ? value.map((item,index)=>typeof item==="string"&&item.trim()?`- ${item.trim()}`:`- [Empty or unsupported summary item ${index+1}]`).join("\n")
          : `[Imported completion summary is an empty array: ${sourcePath}]`;
        else result=`[Imported completion summary has unsupported type ${value===null?"null":typeof value}: ${sourcePath}]`;
        if(result.length>65536) throw new KnowledgeError("limit_exceeded","Completion description exceeds 65536 characters.");
        return result;
      };
      const withoutPreviousCompletionSummary=(description:string,targetId:string)=>{
        const previous=this.database.prepare("SELECT source_path,original_payload_json FROM knowledge_import_sources WHERE project_id=? AND source_id=? AND target_kind='task_completion' AND target_id=? ORDER BY created_at DESC").all(batch.targetProjectId,batch.sourceId,targetId) as Array<{source_path:string;original_payload_json:string|null}>;
        const suffixes=previous.flatMap(row=>{if(!row.original_payload_json) return [];let payload:unknown;try{payload=JSON.parse(row.original_payload_json);}catch{return [];}if(!payload||typeof payload!=="object"||Array.isArray(payload)) return [];return [`\n\nCompletion summary\n${completionSummary((payload as Record<string,unknown>).summary,row.source_path)}`];});
        let result=description,matched=true;
        while(matched){matched=false;for(const suffix of suffixes) if(result.endsWith(suffix)){result=result.slice(0,-suffix.length);matched=true;break;}}
        return result;
      };
      const taskTargets=new Map<string,string>();
      for(const mapping of mappings) if(mapping.targetKind==="task"&&mapping.legacyId) taskTargets.set(mapping.legacyId,stable("task",mapping));
      const threadTargets=new Map<string,string>();
      for(let ordinal=0;ordinal<batch.totalItems;ordinal++){
        const mapping=readMapping(ordinal);
        const payload=(mapping.originalPayload&&typeof mapping.originalPayload==="object"&&!Array.isArray(mapping.originalPayload)?mapping.originalPayload:{}) as Record<string,unknown>;
        let targetId:string|null=null;
        if(mapping.targetKind==="task"){
          targetId=stable("task",mapping); const rawStatus=text(payload.status,"open").replace("-","_"); const status=["open","in_progress","blocked","done","archived"].includes(rawStatus)?rawStatus:"open";
          const priority=["now","next","later"].includes(text(payload.priority,"later"))?text(payload.priority,"later"):"later";
          const description=text([list(payload.problem),list(payload.scope),list(payload.validation)].filter(Boolean).join("\n\n"),`Imported from ${mapping.sourcePath}`,65536,"Task description");
          assertImportTargetUnmodified(mapping,"task",targetId);
          this.database.prepare("INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,status=excluded.status,priority=excluded.priority,revision=knowledge_tasks.revision+1,updated_at=excluded.updated_at")
            .run(targetId,batch.targetProjectId,text(payload.title,mapping.legacyId??mapping.sourcePath,200,"Task title"),description,status,priority,batch.actorPrincipalId,now,now);
        } else if(mapping.targetKind==="memory"){
          targetId=stable("memory",mapping); const body=text(typeof payload.body==="string"?payload.body:JSON.stringify(payload.body??payload),"Imported empty note",65536,"Memory body");
          const memoryStatus=payload.status==="archived"?"archived":"active";
          const tags=Array.isArray(payload.tags)?payload.tags.filter((tag):tag is string=>typeof tag==="string"):[];
          if(tags.length>100||tags.some(tag=>tag.length>100)) throw new KnowledgeError("limit_exceeded","Memory tags exceed logical snapshot limits.");
          assertImportTargetUnmodified(mapping,"memory",targetId);
          this.database.prepare("INSERT INTO knowledge_memories(id,project_id,title,body,category,tags_json,legacy_id,sources_json,status,superseded_by_json,approval_json,revision,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,1,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,category=excluded.category,tags_json=excluded.tags_json,legacy_id=excluded.legacy_id,sources_json=excluded.sources_json,status=excluded.status,approval_json=NULL,revision=knowledge_memories.revision+1,updated_at=excluded.updated_at")
            .run(targetId,batch.targetProjectId,text(payload.title,mapping.legacyId??mapping.sourcePath,200,"Memory title"),body,"note",JSON.stringify(tags),mapping.legacyId,JSON.stringify([{kind:"repository",sourceId:batch.sourceId,repository:batch.sourceRepository,commit:batch.sourceCommit,path:mapping.sourcePath}]),memoryStatus,batch.actorPrincipalId,now,now);
        } else if(mapping.targetKind==="task_completion"){
          continue;
        } else if(mapping.targetKind==="historical_comment"){
          const parentLegacy=mapping.legacyId?.replace(/:note:\d+$/,"")??"",taskId=taskTargets.get(parentLegacy);
          if(!taskId) throw new KnowledgeError("invalid_request",`Historical comment has no imported task: ${mapping.sourcePath}`);
          let threadId=threadTargets.get(parentLegacy); if(!threadId){const parent=mappings.find(item=>item.targetKind==="task"&&item.legacyId===parentLegacy);if(!parent) throw new KnowledgeError("invalid_request","Historical comment parent is missing.");threadId=stable("thread",parent);threadTargets.set(parentLegacy,threadId);
            this.database.prepare("INSERT INTO knowledge_threads(id,project_id,title,body,revision,created_by,created_at,updated_at) VALUES (?,?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,revision=knowledge_threads.revision+1,updated_at=excluded.updated_at").run(threadId,batch.targetProjectId,text(null,`Imported discussion: ${parentLegacy}`,200,"Thread title"),text(null,`Historical comments imported from ${parent.sourcePath}`,65536,"Thread body"),batch.actorPrincipalId,now,now);
            const relationId=stable("task-thread",parent);this.database.prepare("INSERT OR IGNORE INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at) VALUES (?,?,'derived_from','task',?,'thread',?,1,?,?)").run(relationId,batch.targetProjectId,taskId,threadId,batch.actorPrincipalId,now);
          }
          targetId=stable("reply",mapping);this.database.prepare("INSERT INTO knowledge_replies(id,project_id,thread_id,body,revision,created_by,created_at,updated_at) VALUES (?,?,?,?,1,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,revision=knowledge_replies.revision+1,updated_at=excluded.updated_at").run(targetId,batch.targetProjectId,threadId,text(payload.text,JSON.stringify(payload),65536,"Reply body"),batch.actorPrincipalId,now,now);
        } else if(mapping.targetKind==="attachment"){
          if(!attachmentDirectory) throw new KnowledgeError("invalid_request","Attachment directory is required.");
          const slash=mapping.sourcePath.lastIndexOf("/"),parent=mappings.filter(item=>item.targetKind==="memory"&&mapping.sourcePath.startsWith(`${dirname(item.sourcePath)}/`)).sort((a,b)=>b.sourcePath.length-a.sourcePath.length)[0];
          if(!parent) throw new KnowledgeError("invalid_request",`Attachment has no imported note: ${mapping.sourcePath}`); const memoryId=stable("memory",parent);
          const encoded=typeof payload.dataBase64==="string"?payload.dataBase64:"",bytes=Buffer.from(encoded,"base64"),hash=createHash("sha256").update(bytes).digest("hex");
          if(bytes.byteLength!==mapping.size||hash!==mapping.sourceSha256||bytes.toString("base64")!==encoded) throw new KnowledgeError("revision_conflict",`Staged attachment is invalid: ${mapping.sourcePath}`);
          admit();
          publishKnowledgeAttachment(attachmentDirectory, { sha256: hash, size: bytes.byteLength }, bytes);
          targetId=stable("attachment",mapping);this.database.prepare("INSERT INTO knowledge_attachments(id,project_id,record_kind,record_id,filename,media_type,size,sha256,created_by,created_at) VALUES (?,?,'memory',?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET filename=excluded.filename,media_type=excluded.media_type,size=excluded.size,sha256=excluded.sha256")
            .run(targetId,batch.targetProjectId,memoryId,text(payload.fileName,mapping.sourcePath.slice(slash+1),255,"Attachment filename"),text(payload.mediaType,"application/octet-stream",255,"Attachment media type"),bytes.byteLength,hash,batch.actorPrincipalId,now);
        }
        const sourceId=stable("source",mapping);
        this.database.prepare(`INSERT INTO knowledge_import_sources
          (id,project_id,batch_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,original_payload_json,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,2,?,?,?,?) ON CONFLICT(id) DO UPDATE SET batch_id=excluded.batch_id,source_repository=excluded.source_repository,source_commit=excluded.source_commit,source_sha256=excluded.source_sha256,mapping_version=excluded.mapping_version,target_kind=excluded.target_kind,target_id=excluded.target_id,original_payload_json=excluded.original_payload_json,created_at=excluded.created_at`).run(sourceId,batch.targetProjectId,batch.id,batch.sourceId,batch.sourceRepository,batch.sourceCommit,mapping.sourcePath,mapping.legacyId,mapping.sourceSha256,mapping.targetKind,targetId,mapping.targetKind==="attachment"||mapping.originalPayload===undefined?null:JSON.stringify(mapping.originalPayload),now);
      }
      for(let ordinal=0;ordinal<batch.totalItems;ordinal++){const mapping=readMapping(ordinal);if(mapping.targetKind!=="task_completion") continue;const payload=(mapping.originalPayload??{}) as Record<string,unknown>,itemId=typeof payload.item_id==="string"?payload.item_id:null;let targetId=itemId?taskTargets.get(itemId)??null:null;
        if(!targetId&&itemId){const previous=this.database.prepare("SELECT target_id,target_revision FROM knowledge_import_sources WHERE project_id=? AND source_id=? AND legacy_id=? AND target_kind='task'").get(batch.targetProjectId,batch.sourceId,itemId) as {target_id:string|null;target_revision:number|null}|undefined;if(previous?.target_id){const current=this.database.prepare("SELECT revision FROM knowledge_tasks WHERE id=? AND project_id=?").get(previous.target_id,batch.targetProjectId) as {revision:number}|undefined;if(!current||current.revision!==previous.target_revision) throw new KnowledgeError("revision_conflict",`Locally changed completion target blocks publication: ${mapping.sourcePath}`);targetId=previous.target_id;}}
        const summary=completionSummary(payload.summary,mapping.sourcePath);
        if(targetId){const current=this.database.prepare("SELECT description FROM knowledge_tasks WHERE id=? AND project_id=?").get(targetId,batch.targetProjectId) as {description:string}|undefined;if(!current) throw new KnowledgeError("revision_conflict",`Completion target is missing: ${mapping.sourcePath}`);const base=withoutPreviousCompletionSummary(current.description,targetId),description=`${base}\n\nCompletion summary\n${summary}`;if(description.length>65536) throw new KnowledgeError("limit_exceeded","Completion description exceeds 65536 characters.");this.database.prepare("UPDATE knowledge_tasks SET description=?, status='done', revision=revision+1, updated_at=? WHERE id=? AND project_id=?").run(description,now,targetId,batch.targetProjectId);}
        else{targetId=stable("task",mapping);assertImportTargetUnmodified(mapping,"task",targetId,"task_completion");this.database.prepare("INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at) VALUES (?,?,?,?,'done','later',1,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,description=excluded.description,status='done',priority=excluded.priority,revision=knowledge_tasks.revision+1,updated_at=excluded.updated_at").run(targetId,batch.targetProjectId,text(payload.title,mapping.legacyId??mapping.sourcePath,200,"Completion title"),summary,batch.actorPrincipalId,now,now);}
        if(mapping.legacyId) taskTargets.set(mapping.legacyId,targetId);if(itemId) taskTargets.set(itemId,targetId);
        const sourceId=stable("source",mapping);this.database.prepare(`INSERT INTO knowledge_import_sources (id,project_id,batch_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,original_payload_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,2,?,?,?,?) ON CONFLICT(id) DO UPDATE SET batch_id=excluded.batch_id,source_repository=excluded.source_repository,source_commit=excluded.source_commit,source_sha256=excluded.source_sha256,mapping_version=excluded.mapping_version,target_kind=excluded.target_kind,target_id=excluded.target_id,original_payload_json=excluded.original_payload_json,created_at=excluded.created_at`).run(sourceId,batch.targetProjectId,batch.id,batch.sourceId,batch.sourceRepository,batch.sourceCommit,mapping.sourcePath,mapping.legacyId,mapping.sourceSha256,mapping.targetKind,targetId,JSON.stringify(mapping.originalPayload??null),now);
      }
      const importedTaskIds=new Set((this.database.prepare("SELECT DISTINCT target_id FROM knowledge_import_sources WHERE project_id=? AND source_id=? AND target_kind IN ('task','task_completion') AND target_id IS NOT NULL").all(batch.targetProjectId,batch.sourceId) as Array<{target_id:string}>).map(row=>row.target_id));
      for(const targetId of taskTargets.values()) importedTaskIds.add(targetId);
      const relationId=(source:string,target:string)=>{const key=[source,target].sort().join("\0");return createHash("sha256").update(`${batch.targetProjectId}\0${batch.sourceId}\0relates_to\0${key}`).digest("hex").slice(0,32);};
      const followupRelationId=(followup:string,completed:string)=>createHash("sha256").update(`${batch.targetProjectId}\0${batch.sourceId}\0followup\0${followup}\0${completed}`).digest("hex").slice(0,32);
      const desiredRelationIds=new Set<string>();
      for(let ordinal=0;ordinal<batch.totalItems;ordinal++){const mapping=readMapping(ordinal);if(!mapping.legacyId) continue;const payload=(mapping.originalPayload??{}) as Record<string,unknown>;
        if(mapping.targetKind==="task"){const links=payload.links&&typeof payload.links==="object"&&!Array.isArray(payload.links)?payload.links as Record<string,unknown>:null,related=Array.isArray(links?.related_ids)?links.related_ids.filter((value):value is string=>typeof value==="string"):[];
          for(const legacy of related){const source=taskTargets.get(mapping.legacyId),target=taskTargets.get(legacy);if(!source||!target||source===target) continue;const id=relationId(source,target);desiredRelationIds.add(id);this.database.prepare("INSERT OR IGNORE INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at) VALUES (?,?,'relates_to','task',?,'task',?,1,?,?)").run(id,batch.targetProjectId,source,target,batch.actorPrincipalId,now);}}
        if(mapping.targetKind==="task_completion"){const completed=taskTargets.get(mapping.legacyId),followups=Array.isArray(payload.followup_ids)?payload.followup_ids.filter((value):value is string=>typeof value==="string"):[];
          for(const legacy of followups){const followup=taskTargets.get(legacy);if(!completed||!followup||completed===followup) continue;const id=followupRelationId(followup,completed);desiredRelationIds.add(id);this.database.prepare("INSERT OR IGNORE INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at) VALUES (?,?,'derived_from','task',?,'task',?,1,?,?)").run(id,batch.targetProjectId,followup,completed,batch.actorPrincipalId,now);}}
      }
      const existingRelations=this.database.prepare("SELECT id,type,source_id,target_id FROM knowledge_relations WHERE project_id=? AND type IN ('relates_to','derived_from') AND source_kind='task' AND target_kind='task'").all(batch.targetProjectId) as Array<{id:string;type:string;source_id:string;target_id:string}>;
      const deleteRelation=this.database.prepare("DELETE FROM knowledge_relations WHERE id=? AND project_id=?");
      for(const relation of existingRelations) if(importedTaskIds.has(relation.source_id)&&importedTaskIds.has(relation.target_id)&&(relation.id===relationId(relation.source_id,relation.target_id)||relation.id===followupRelationId(relation.source_id,relation.target_id))&&!desiredRelationIds.has(relation.id)) deleteRelation.run(relation.id,batch.targetProjectId);
      for(const mapping of mappings){
        const sourceId=stable("source",mapping),targetTable=mapping.targetKind==="task"||mapping.targetKind==="task_completion"?"knowledge_tasks":mapping.targetKind==="memory"?"knowledge_memories":mapping.targetKind==="historical_comment"?"knowledge_replies":null;
        if(!targetTable) continue;
        const source=this.database.prepare("SELECT target_id FROM knowledge_import_sources WHERE id = ?").get(sourceId) as {target_id:string|null}|undefined;
        if(!source?.target_id) continue;
        const target=this.database.prepare(`SELECT revision FROM ${targetTable} WHERE id = ? AND project_id = ?`).get(source.target_id,batch.targetProjectId) as {revision:number}|undefined;
        if(target){if(targetTable==="knowledge_tasks") this.database.prepare("UPDATE knowledge_import_sources SET target_revision=? WHERE project_id=? AND target_id=? AND target_kind IN ('task','task_completion')").run(target.revision,batch.targetProjectId,source.target_id);else this.database.prepare("UPDATE knowledge_import_sources SET target_revision = ? WHERE id = ?").run(target.revision,sourceId);}
      }
      this.database.prepare("DELETE FROM knowledge_import_staging WHERE batch_id=?").run(batchId);
      this.database.prepare("UPDATE knowledge_import_batches SET status='published', published_at=?, updated_at=? WHERE id=?").run(now,now,batchId);
      admit();
      return this.getHubImport(batchId)!;
    }).immediate();}catch(error){
      if(refused===undefined){
        try{this.database.transaction(()=>{admit();this.database.prepare("DELETE FROM knowledge_import_staging WHERE batch_id=?").run(batchId);this.database.prepare("UPDATE knowledge_import_batches SET status='failed',error=?,updated_at=? WHERE id=? AND status='staging'").run(error instanceof Error?error.message.slice(0,2000):"Import publication failed.",now,batchId);}).immediate();}
        catch(markError){if(markError!==refused) throw markError;}
      }
      throw refused??error;
    }
  }

  /** S4u projection: current discussion content only, never raw history or installation data. */
  exportUserDiscussions(projectId: string, maxBytes: number): Record<string, unknown> {
    return this.database.transaction(() => {
      const project = this.database.prepare("SELECT id, name FROM knowledge_projects WHERE id = ? AND status = 'active'").get(projectId);
      if (!project) throw new Error("Discussion project unavailable.");
      const definitions = [
        { table: "knowledge_threads", fields: "id, title, body, revision, created_at AS createdAt, updated_at AS updatedAt", text: "length(CAST(title AS BLOB)) + length(CAST(body AS BLOB))" },
        { table: "knowledge_replies", fields: "id, thread_id AS threadId, body, revision, created_at AS createdAt, updated_at AS updatedAt", text: "length(CAST(body AS BLOB))" },
      ];
      let bytes = 0;
      for (const { table, text } of definitions) {
        const size = this.database.prepare(`SELECT count(*) AS count, coalesce(sum(${text}), 0) AS bytes FROM (SELECT * FROM ${table} WHERE project_id = ? LIMIT 1001)`).get(projectId) as { count: number; bytes: number };
        bytes += size.bytes;
        if (size.count > 1000 || bytes > Math.min(maxBytes, 16 * 1024 ** 2)) throw new Error("Discussion export exceeds content limits.");
      }
      const invalid = this.database.prepare("SELECT 1 FROM knowledge_replies r LEFT JOIN knowledge_threads t ON r.thread_id = t.id AND r.project_id = t.project_id WHERE r.project_id = ? AND t.id IS NULL LIMIT 1").get(projectId);
      if (invalid) throw new Error("Discussion references an unavailable thread.");
      const rows = definitions.map(({ table, fields }) => this.database.prepare(`SELECT ${fields} FROM ${table} WHERE project_id = ? ORDER BY id LIMIT 1000`).all(projectId));
      return { project, threads: rows[0], replies: rows[1] };
    })();
  }

  exportKnowledgeProject(projectId: string): KnowledgeProjectSnapshot | null {
    const project = this.database.prepare("SELECT * FROM knowledge_projects WHERE id = ?").get(projectId) as Record<string, unknown> | undefined;
    if (!project) return null;
    const table = (name: string) => this.database.prepare(`SELECT * FROM ${name} WHERE project_id = ? ORDER BY id`).all(projectId) as Array<Record<string, unknown>>;
    const memories = table("knowledge_memories");
    const history:Array<Record<string,unknown>> = table("knowledge_history").map((value, index) => { const { id, ...row }=value; void id; return { ordinal: index + 1, ...row }; });
    const required = new Set<string>();
    for (const rows of [table("knowledge_threads"), table("knowledge_replies"), table("knowledge_tasks"), memories, table("knowledge_relations"), history, table("knowledge_attachments")]) {
      for (const row of rows) for (const key of ["created_by", "principal_id"]) if (typeof row[key] === "string") required.add(row[key] as string);
    }
    for (const row of memories) {
      if (typeof row.approval_json !== "string" || !row.approval_json) continue;
      const approval = JSON.parse(row.approval_json) as { principalId?: unknown };
      if (typeof approval.principalId === "string") required.add(approval.principalId);
    }
    const importSources=table("knowledge_import_sources").map(row=>{const result={...row};delete result.batch_id;return result;});
    return { project, threads: table("knowledge_threads"), replies: table("knowledge_replies"), tasks: table("knowledge_tasks"), memories,
      relations: table("knowledge_relations"), history, attachments: table("knowledge_attachments"), importSources, requiredPrincipals: [...required].sort() };
  }

  /**
   * The first of `ids` with no `remote_principals` row, or null. Read-only:
   * the logical import checks every historical author before it publishes an
   * attachment, and the import transaction checks again. The reserved
   * operator author (step 56) is found only as the row the schema admits.
   */
  missingKnowledgePrincipal(ids: readonly string[]): string | null {
    const present = this.database.prepare("SELECT 1 FROM remote_principals WHERE id = ?");
    for (const id of ids) if (!present.get(id)) return id;
    return null;
  }

  importKnowledgeProject(snapshot: KnowledgeProjectSnapshot): void {
    this.database.transaction(() => {
      const projectId = snapshot.project.id;
      if (typeof projectId !== "string" || this.database.prepare("SELECT 1 FROM knowledge_projects WHERE id = ?").get(projectId)) throw new KnowledgeError("invalid_request", "Knowledge project already exists or has an invalid ID.");
      for (const principalId of snapshot.requiredPrincipals) if (!this.database.prepare("SELECT 1 FROM remote_principals WHERE id = ?").get(principalId)) throw new KnowledgeError("invalid_request", `Required historical principal is missing: ${principalId}`);
      const columns:Record<string,string[]>={
        knowledge_projects:["id","name","status","revision","created_at","updated_at"],
        knowledge_threads:["id","project_id","title","body","revision","created_by","created_at","updated_at"],
        knowledge_replies:["id","project_id","thread_id","body","revision","created_by","created_at","updated_at"],
        knowledge_tasks:["id","project_id","title","description","status","priority","revision","created_by","created_at","updated_at","current_state_json"],
        knowledge_memories:["id","project_id","title","body","category","tags_json","legacy_id","sources_json","status","superseded_by_json","approval_json","revision","created_by","created_at","updated_at"],
        knowledge_relations:["id","project_id","type","source_kind","source_id","target_kind","target_id","revision","created_by","created_at"],
        knowledge_history:["ordinal","project_id","record_kind","record_id","operation","previous_json","principal_id","authentication_method","revision","created_at"],
        knowledge_attachments:["id","project_id","record_kind","record_id","filename","media_type","size","sha256","created_by","created_at"],
        knowledge_import_sources:["id","project_id","source_id","source_repository","source_commit","source_path","legacy_id","source_sha256","mapping_version","target_kind","target_id","original_payload_json","created_at","target_revision"],
      };
      const insert = (table: string, rows: Array<Record<string, unknown>>) => {
        const expected=columns[table]!;
        for (const original of rows) {
          // Exports before schema 33 have no task state column; a missing state means none was recorded.
          const row=table==="knowledge_tasks"&&!("current_state_json" in original)?{...original,current_state_json:null}:original;
          if(Object.keys(row).sort().join("\0")!==[...expected].sort().join("\0")) throw new KnowledgeError("invalid_request", `Invalid ${table} record shape.`);
          if(table!=="knowledge_projects"&&row.project_id!==projectId) throw new KnowledgeError("invalid_request", `Foreign project record in ${table}.`);
          const inserted=table==="knowledge_history"?expected.filter(column=>column!=="ordinal"):expected;
          this.database.prepare(`INSERT INTO ${table} (${inserted.join(",")}) VALUES (${inserted.map(() => "?").join(",")})`).run(...inserted.map(key => row[key]));
        }
      };
      insert("knowledge_projects", [snapshot.project]);
      insert("knowledge_threads", snapshot.threads); insert("knowledge_tasks", snapshot.tasks); insert("knowledge_memories", snapshot.memories);
      insert("knowledge_replies", snapshot.replies); insert("knowledge_relations", snapshot.relations); insert("knowledge_history", snapshot.history); insert("knowledge_attachments", snapshot.attachments);
      insert("knowledge_import_sources", snapshot.importSources);
    }).immediate();
  }

  listProjects(): Project[] {
    const rows = this.database.prepare("SELECT * FROM projects ORDER BY name COLLATE NOCASE").all() as ProjectRow[];
    return rows.map(mapProject);
  }

  getProject(id: string): Project | null {
    const row = this.database.prepare("SELECT * FROM projects WHERE id = ?").get(id) as ProjectRow | undefined;
    return row ? mapProject(row) : null;
  }

  addProject(input: ProjectRegistration): Project {
    const now = new Date().toISOString();
    const id = randomUUID();
    this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO projects (
          id, name, repository_path, port, launch_preset, executable, args_json,
          healthcheck_path, startup_timeout_ms, created_at, updated_at, godot_web_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '/', 45000, ?, ?, ?)
      `).run(id, input.name, input.repositoryPath, input.port, input.launchPreset ?? "auto", input.executable, JSON.stringify(input.args), now, now,
        input.godotWeb ? JSON.stringify(input.godotWeb) : null);
      this.audit(id, "project.created", "local-user", {
        repositoryPath: input.repositoryPath,
        port: input.port,
        launchPreset: input.launchPreset ?? "auto",
        executable: input.executable,
        args: input.args,
        ...(input.godotWeb ? { godotWeb: input.godotWeb } : {}),
      });
    })();
    return this.getProject(id)!;
  }

  setProjectGodotWeb(projectId: string, input: ProjectGodotWebUpdate, actor: string): void {
    if ((input.launchPreset === "godot-web") !== Boolean(input.godotWeb)) throw new Error("Godot Web configuration requires the godot-web preset.");
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE projects SET launch_preset = ?, godot_web_json = ?, executable = ?, args_json = ?, tls_mode = 'off',
          tls_key_path = NULL, tls_cert_path = NULL, tls_ca_path = NULL, updated_at = ?,
          configuration_revision = configuration_revision + 1
        WHERE id = ?
      `).run(input.launchPreset, input.godotWeb ? JSON.stringify(input.godotWeb) : null, input.executable, JSON.stringify(input.args), now, projectId);
      if (result.changes === 0) throw new Error("Nie znaleziono projektu.");
      this.audit(projectId, "project.godot_web_configured", actor, { launchPreset: input.launchPreset, godotWeb: input.godotWeb });
    })();
  }

  assertProjectRemovalAllowed(projectId: string, now = new Date().toISOString()): void {
    if (this.getEffectiveReservation(projectId, now)) throw new ReservationError("claim_conflict", "Registration is claimed.");
    if (this.database.prepare("SELECT 1 FROM dev_environment_vaults WHERE project_id = ?").get(projectId)) {
      throw new Error("Project has an encrypted DEV vault; removal requires a dedicated owner-authorized vault deletion workflow.");
    }
  }

  /**
   * Removes the registration and its cascading rows. `now` defaults to the
   * current instant; the detach writer passes its own inside its transaction,
   * where this transaction becomes a savepoint.
   */
  removeProject(projectId: string, actor: string, now = new Date().toISOString()): void {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Nie znaleziono projektu.");
    this.database.transaction(() => {
      this.assertProjectRemovalAllowed(projectId, now);
      const cancellationRequestedAttempts = this.database.prepare(`
        UPDATE remote_verification_attempts
        SET phase = 'cancel_requested', version = version + 1, last_reported_at = ?
        WHERE phase IN ('assigned', 'preparing', 'running', 'uncertain') AND EXISTS (
          SELECT 1 FROM remote_worker_project_grants grant
          JOIN remote_verification_requests request ON request.id = remote_verification_attempts.request_id
          WHERE grant.worker_id = remote_verification_attempts.worker_id
            AND grant.project_id = request.project_id
            AND grant.local_project_id = ?
        )
      `).run(now, projectId).changes;
      const cancelledRemoteRequests = this.database.prepare(`
        UPDATE remote_verification_requests
        SET phase = 'cancelled', updated_at = ?
        WHERE phase = 'pending' AND EXISTS (
          SELECT 1 FROM remote_worker_project_grants grant
          WHERE grant.worker_id = remote_verification_requests.worker_id
            AND grant.project_id = remote_verification_requests.project_id
            AND grant.local_project_id = ?
        )
      `).run(now, projectId).changes;
      this.database.prepare(`
        INSERT INTO controller_audit_events(event_type, actor, details_json, created_at)
        VALUES ('project.removed', ?, ?, ?)
      `).run(actor, JSON.stringify({
        projectId: project.id,
        name: project.name,
        repositoryPath: project.repositoryPath,
        port: project.port,
        cancelledRemoteRequests,
        cancellationRequestedAttempts,
      }), now);
      this.database.prepare(`
        UPDATE knowledge_project_runtime_links
        SET runtime_project_id = NULL, unlinked_at = ?
        WHERE runtime_project_id = ?
      `).run(now, projectId);
      const result = this.database.prepare("DELETE FROM projects WHERE id = ?").run(projectId);
      if (result.changes === 0) throw new Error("Nie znaleziono projektu.");
    })();
  }

  updateProjectLaunch(projectId: string, input: {
    tlsMode: "off" | "generated" | "custom";
    tlsKeyPath: string | null;
    tlsCertPath: string | null;
    tlsCaPath: string | null;
    executable: string;
    args: string[];
  }, actor = "local-user"): void {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE projects SET
          tls_mode = ?, tls_key_path = ?, tls_cert_path = ?, tls_ca_path = ?,
          executable = ?, args_json = ?, updated_at = ?, configuration_revision = configuration_revision + 1
        WHERE id = ?
      `).run(
        input.tlsMode,
        input.tlsKeyPath,
        input.tlsCertPath,
        input.tlsCaPath,
        input.executable,
        JSON.stringify(input.args),
        now,
        projectId,
      );
      if (result.changes === 0) throw new Error("Nie znaleziono projektu.");
      this.audit(projectId, "project.launch_updated", actor, input);
    })();
  }

  updateProjectEnvironment(projectId: string, environment: Record<string, string>, actor: string): void {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Nie znaleziono projektu.");
    this.saveProjectEnvironmentProfile(projectId, { name: project.selectedEnvironmentProfile, environment }, actor);
  }

  saveProjectEnvironmentProfile(projectId: string, profile: Project["environmentProfiles"][number], actor: string): void {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Nie znaleziono projektu.");
    const profiles = [...project.environmentProfiles.filter(({ name }) => name !== profile.name), profile]
      .sort((left, right) => left.name.localeCompare(right.name));
    const environment = project.selectedEnvironmentProfile === profile.name ? profile.environment : project.environment;
    this.persistEnvironmentProfiles(projectId, profiles, project.selectedEnvironmentProfile, environment, actor, "project.environment_profile_saved", profile.name, Object.keys(profile.environment));
  }

  deleteProjectEnvironmentProfile(projectId: string, profileName: string, actor: string): void {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Nie znaleziono projektu.");
    const profiles = project.environmentProfiles.filter(({ name }) => name !== profileName);
    this.persistEnvironmentProfiles(projectId, profiles, project.selectedEnvironmentProfile, project.environment, actor, "project.environment_profile_deleted", profileName, []);
  }

  selectProjectEnvironmentProfile(projectId: string, profileName: string, actor: string): void {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Nie znaleziono projektu.");
    const profile = project.environmentProfiles.find(({ name }) => name === profileName);
    if (!profile) throw new Error("Nie znaleziono profilu środowiska.");
    this.persistEnvironmentProfiles(projectId, project.environmentProfiles, profileName, profile.environment, actor, "project.environment_profile_selected", profileName, Object.keys(profile.environment));
  }

  saveProjectTestEnvironmentProfile(projectId: string, profile: TestEnvironmentProfile, actor: string): void {
    const project = this.requireProjectRow(projectId);
    const profiles = [...project.testEnvironmentProfiles.filter(({ name }) => name !== profile.name), profile]
      .sort((left, right) => left.name.localeCompare(right.name));
    this.persistTestEnvironment(projectId, profiles, project.testPresetProfiles, actor, "project.test_profile_saved", {
      profileName: profile.name,
      mode: profile.policy.mode,
      serverProfile: profile.policy.serverProfile,
      nodeEnv: profile.nodeEnv,
      variableNames: Object.keys(profile.environment).sort(),
    });
  }

  deleteProjectTestEnvironmentProfile(projectId: string, profileName: string, actor: string): void {
    const project = this.requireProjectRow(projectId);
    const profiles = project.testEnvironmentProfiles.filter(({ name }) => name !== profileName);
    this.persistTestEnvironment(projectId, profiles, project.testPresetProfiles, actor, "project.test_profile_deleted", { profileName });
  }

  assignProjectTestPresetProfile(projectId: string, presetId: string, profileName: string | null, actor: string): void {
    const project = this.requireProjectRow(projectId);
    const assignments = { ...project.testPresetProfiles };
    if (profileName) assignments[presetId] = profileName;
    else delete assignments[presetId];
    this.persistTestEnvironment(projectId, project.testEnvironmentProfiles, assignments, actor, "project.test_preset_profile_assigned", { presetId, profileName });
  }

  setProjectTestPresetTimeout(projectId: string, presetId: string, timeoutMs: number | null, actor: string): void {
    const project = this.requireProjectRow(projectId);
    const timeouts = { ...project.testPresetTimeouts };
    if (timeoutMs === null) delete timeouts[presetId];
    else timeouts[presetId] = timeoutMs;
    this.database.transaction(() => {
      this.database.prepare("UPDATE projects SET test_preset_timeouts_json = ?, updated_at = ?, configuration_revision = configuration_revision + 1 WHERE id = ?")
        .run(JSON.stringify(timeouts), new Date().toISOString(), projectId);
      this.audit(projectId, "project.test_preset_timeout_set", actor, { presetId, timeoutMs });
    })();
  }

  private persistTestEnvironment(
    projectId: string,
    profiles: TestEnvironmentProfile[],
    presetProfiles: Record<string, string>,
    actor: string,
    eventType: string,
    details: Record<string, unknown>,
  ): void {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE projects SET test_environment_profiles_json = ?, test_preset_profiles_json = ?, updated_at = ?,
          configuration_revision = configuration_revision + 1
        WHERE id = ?
      `).run(JSON.stringify(profiles), JSON.stringify(presetProfiles), now, projectId);
      if (result.changes === 0) throw new Error("Nie znaleziono projektu.");
      this.audit(projectId, eventType, actor, details);
    })();
  }

  private requireProjectRow(projectId: string): Project {
    const project = this.getProject(projectId);
    if (!project) throw new Error("Nie znaleziono projektu.");
    return project;
  }

  private persistEnvironmentProfiles(
    projectId: string,
    profiles: Project["environmentProfiles"],
    selectedProfile: string,
    environment: Record<string, string>,
    actor: string,
    eventType: string,
    profileName: string,
    variableNames: string[],
  ): void {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE projects SET environment_profiles_json = ?, selected_environment_profile = ?,
          environment_json = ?, updated_at = ?, configuration_revision = configuration_revision + 1 WHERE id = ?
      `).run(JSON.stringify(profiles), selectedProfile, JSON.stringify(environment), now, projectId);
      if (result.changes === 0) throw new Error("Nie znaleziono projektu.");
      this.audit(projectId, eventType, actor, { profileName, variableNames: variableNames.sort() });
    })();
  }

  getProjectConfigurationRevision(projectId: string): number | null {
    const row = this.database.prepare("SELECT configuration_revision FROM projects WHERE id = ?").get(projectId) as { configuration_revision: number } | undefined;
    return row ? row.configuration_revision : null;
  }

  /**
   * One immediate transaction checks lease ownership and the revision, applies
   * the change, increments the revision and writes the attributable audit event.
   * A refusal or a no-op changes no configuration and writes no audit event;
   * only the shared lease expiry bookkeeping may run.
   */
  commitScopedConfiguration(input: ScopedConfigurationCommit): ScopedConfigurationCommitResult {
    return this.database.transaction((): ScopedConfigurationCommitResult => {
      const project = this.getProject(input.projectId);
      const revision = this.getProjectConfigurationRevision(input.projectId);
      if (!project || revision === null) return { status: "project_missing" };
      if (this.schemaVersion() >= 61) {
        if (input.claim) return { status: "claim_stale" };
        if (this.getActiveReservation(input.projectId)) return { status: "claim_required" };
        return this.applyConfigurationChange(input, project, revision);
      }
      this.expireReservations(input.projectId);
      const row = this.activeReservationRow(input.projectId);
      if (input.claim === null) {
        if (row) return { status: "claim_required" };
      } else if (!row || row.id !== input.claim.reservationId || row.kind !== "agent" || row.owner !== input.claim.owner
        || !equalHash(row.token_hash, input.claim.leaseTokenHash) || !equalBinding(row, input.claim.binding)) {
        return { status: "claim_stale" };
      } else if (input.claim.worktreePath !== undefined && row.worktree_path !== input.claim.worktreePath) {
        return { status: "claim_worktree_mismatch" };
      }
      return this.applyConfigurationChange(input, project, revision);
    }).immediate();
  }

  /** Both actor kinds use this one revision/mutation/audit implementation inside their owning transaction. */
  private applyConfigurationChange(input: Pick<ScopedConfigurationCommit, "projectId" | "expectedRevision" | "change"> & {
    claim: { reservationId: string } | null;
    attribution: ScopedConfigurationCommit["attribution"] | { principalId: string; operationId: string };
  }, project: Project, revision: number): ScopedConfigurationCommitResult {
    if (revision !== input.expectedRevision) return { status: "revision_conflict" };
    const { change } = input;
    let eventType: string;
    let changed: Record<string, unknown>;
    if (change.kind === "select_environment_profile") {
      const profile = project.environmentProfiles.find(({ name }) => name === change.profileName);
      if (!profile) return { status: "profile_not_found" };
      if (project.selectedEnvironmentProfile === profile.name) return { status: "noop", revision };
      this.database.prepare(`UPDATE projects SET selected_environment_profile = ?, environment_json = ?, updated_at = ?,
        configuration_revision = configuration_revision + 1 WHERE id = ? AND configuration_revision = ?`)
        .run(profile.name, JSON.stringify(profile.environment), new Date().toISOString(), input.projectId, revision);
      eventType = "configuration.environment_profile_selected";
      changed = { selectedProfile: profile.name };
    } else {
      const timeouts = { ...project.testPresetTimeouts };
      if ((timeouts[change.presetId] ?? null) === change.timeoutMs) return { status: "noop", revision };
      if (change.timeoutMs === null) delete timeouts[change.presetId];
      else {
        if (!(change.presetId in timeouts) && Object.keys(timeouts).length >= change.overrideLimit) return { status: "override_limit" };
        timeouts[change.presetId] = change.timeoutMs;
      }
      this.database.prepare(`UPDATE projects SET test_preset_timeouts_json = ?, updated_at = ?,
        configuration_revision = configuration_revision + 1 WHERE id = ? AND configuration_revision = ?`)
        .run(JSON.stringify(timeouts), new Date().toISOString(), input.projectId, revision);
      eventType = "configuration.test_preset_timeout_set";
      changed = { presetId: change.presetId, timeoutMs: change.timeoutMs };
    }
    // Attribution only: no ENV names or values, lease secrets or session handles.
    this.audit(input.projectId, eventType, `principal:${input.attribution.principalId}`, {
      principalId: input.attribution.principalId, ...("credentialId" in input.attribution ? { credentialId: input.attribution.credentialId } : { authenticationMethod: "provider_session" }),
      operationId: input.attribution.operationId, reservationId: input.claim?.reservationId ?? null,
      previousRevision: revision, revision: revision + 1, outcome: "completed", ...changed,
    });
    return { status: "completed", revision: revision + 1 };
  }

  beginHumanConfiguration(intent: HumanConfigurationIntent): ScopedConfigurationReceipt | null {
    if (this.getActiveReservation(intent.projectId) && this.schemaVersion() >= 61) throw new RuntimeAccessDenied();
    return new HumanConfigurationQueries(this.database, this.humanRuntime()).begin(intent);
  }

  commitHumanConfiguration(input: HumanConfigurationCommit): ScopedConfigurationReceipt {
    return this.database.transaction(() => {
      const { intent } = input, request = intent.request;
      const change: ScopedConfigurationCommit["change"] = request.operation === "select_environment_profile"
        ? { kind: request.operation, profileName: request.name }
        : { kind: request.operation, presetId: request.presetId, timeoutMs: request.timeoutMs, overrideLimit: SCOPED_TEST_PRESET_OVERRIDE_LIMIT };
      const queries = new HumanConfigurationQueries(this.database, this.humanRuntime());
      if (this.getActiveReservation(intent.projectId) && this.schemaVersion() >= 61) throw new RuntimeAccessDenied();
      queries.authorize(intent);
      if (queries.read(intent).state !== "pending") throw new RuntimeAccessDenied();
      const action = change.kind === "select_environment_profile" ? "profiles:select" : "config:write";
      if (!intent.authority.permissions.includes(action)) throw new RuntimeAccessDenied();
      const project = this.getProject(intent.projectId), revision = this.getProjectConfigurationRevision(intent.projectId);
      if (!project || revision === null) throw new RuntimeAccessDenied();
      const result = this.applyConfigurationChange({ projectId: intent.projectId, expectedRevision: request.expectedRevision, change,
        claim: intent.reservationId ? { reservationId: intent.reservationId } : null,
        attribution: { principalId: intent.authority.principalId, operationId: input.operationId } }, project, revision);
      if (result.status !== "completed" && result.status !== "noop") throw new ScopedRuntimeError(result.status, "Configuration change refused.");
      const base = { schemaVersion: 1 as const, operationId: input.operationId, projectId: intent.projectId,
        configurationRevision: result.revision, outcome: result.status, replayed: false, observedAt: new Date().toISOString() };
      const receipt: ScopedConfigurationReceipt = change.kind === "select_environment_profile"
        ? { ...base, operation: change.kind, selectedProfile: change.profileName }
        : { ...base, operation: change.kind, presetId: change.presetId, timeoutMs: change.timeoutMs };
      // Failure here rolls back configuration, revision and audit on this same connection.
      queries.finish(intent, receipt);
      return receipt;
    }).immediate();
  }

  setSelectedWorktree(projectId: string, path: string, actor = "local-user"): void {
    const now = new Date().toISOString();
    this.database.transaction(() => {
      const result = this.database.prepare(
        "UPDATE projects SET selected_worktree_path = ?, updated_at = ? WHERE id = ?",
      ).run(path, now, projectId);
      if (result.changes === 0) throw new Error("Nie znaleziono projektu.");
      this.audit(projectId, "worktree.selected", actor, { path });
    })();
  }

  /** Server-only policy, token verifier and generation. Requires an admitted core phase in strict mode. */
  getAuthenticationPolicy(): AuthenticationPolicy {
    return this.authentication.getAuthenticationPolicy();
  }

  saveAuthenticationPolicy(policy: AuthenticationPolicy, event: string, actor: string): void {
    this.authentication.saveAuthenticationPolicy(policy, event, actor);
  }

  getServerCapacitySettings(): ServerCapacitySettings {
    const row = this.database.prepare("SELECT value_json FROM controller_settings WHERE key = 'server_capacity'")
      .get() as { value_json: string } | undefined;
    if (!row) return { enabled: false, limit: 2 };
    const value = JSON.parse(row.value_json) as Partial<ServerCapacitySettings>;
    return {
      enabled: value.enabled === true,
      limit: Number.isInteger(value.limit) && value.limit! >= 1 && value.limit! <= 64 ? value.limit! : 2,
    };
  }

  setServerCapacitySettings(settings: ServerCapacitySettings): void {
    this.database.transaction(() => {
      const now = new Date().toISOString();
      this.database.prepare(`
        INSERT INTO controller_settings(key, value_json, updated_at)
        VALUES ('server_capacity', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(JSON.stringify(settings), now);
      this.database.prepare(`
        INSERT INTO controller_audit_events(event_type, actor, details_json, created_at)
        VALUES ('server_capacity.updated', 'local-user', ?, ?)
      `).run(JSON.stringify(settings), now);
    })();
  }

  getTestQueueSettings(): TestQueueSettings {
    const row = this.database.prepare("SELECT value_json FROM controller_settings WHERE key = 'test_queue'")
      .get() as { value_json: string } | undefined;
    if (!row) return { limit: 1 };
    const value = JSON.parse(row.value_json) as Partial<TestQueueSettings>;
    return { limit: Number.isInteger(value.limit) && value.limit! >= 1 && value.limit! <= 16 ? value.limit! : 1 };
  }

  setTestQueueSettings(settings: TestQueueSettings): void {
    this.database.transaction(() => {
      const now = new Date().toISOString();
      this.database.prepare(`
        INSERT INTO controller_settings(key, value_json, updated_at)
        VALUES ('test_queue', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `).run(JSON.stringify(settings), now);
      this.database.prepare(`
        INSERT INTO controller_audit_events(event_type, actor, details_json, created_at)
        VALUES ('test_queue.updated', 'local-user', ?, ?)
      `).run(JSON.stringify(settings), now);
    })();
  }

  scanTestHistory(...args: Parameters<StateStore["scanTestHistory"]>) {
    return new TestHistoryQueries(this.database).scan(...args);
  }
  getTestSummary(projectId: string, runId: string) {
    return new TestHistoryQueries(this.database).get(projectId, runId);
  }
  getTestHistoryCoverage(projectId: string) {
    return new TestHistoryQueries(this.database).coverage(projectId);
  }

  countTestRuns(phases: TestRunPhase[], projectId?: string, worktreePath?: string): number {
    return this.testRuns.countTestRuns(phases, projectId, worktreePath);
  }

  listPendingTestRuns(): PendingTestRun[] {
    return this.testRuns.listPendingTestRuns();
  }

  listTestRuns(projectId?: string, limit = 50): TestRun[] {
    return this.testRuns.listTestRuns(projectId, limit);
  }

  hasTestRun(id: string): boolean {
    return this.testRuns.hasTestRun(id);
  }

  getTestRun(id: string): TestRun | null {
    return this.testRuns.getTestRun(id);
  }

  getTestRunStatus(id: string): TestRunStatusRecord | null {
    return this.testRuns.getTestRunStatus(id);
  }

  findTestRunByIdempotency(actor: string, idempotencyKey: string): TestRun | null {
    return this.testRuns.findTestRunByIdempotency(actor, idempotencyKey);
  }

  getTestRunRequester(id: string): TestRunRequester | null { return this.testRuns.getTestRunRequester(id); }

  getHumanTestRunRequester(id: string): HumanTestRunRequester | null { return this.testRuns.getHumanTestRunRequester(id); }

  saveTestRun(run: TestRun, idempotencyKey?: string, requester?: VerificationRequester): void {
    return this.testRuns.saveTestRun(run, idempotencyKey, requester);
  }

  pruneTestSummaryHistory(): number {
    return this.testRuns.pruneTestSummaryHistory();
  }

  markInterruptedTestRuns(): void {
    return this.testRuns.markInterruptedTestRuns();
  }

  recordTestRunAdministration(entry: TestRunAdministrationAuditEntry): void {
    this.testRuns.recordTestRunAdministration(entry);
  }

  listTestRunAdministration(runId: string, limit: number): TestRunAdministrationRecord[] {
    return this.testRuns.listTestRunAdministration(runId, limit);
  }

  getRemotePrincipal(id: string): RemotePrincipal | null {
    return this.identity.getPrincipal(id);
  }

  saveRemotePrincipal(principal: RemotePrincipal, actor: string): void {
    this.identity.savePrincipal(principal, actor);
  }

  humanRuntime(): HumanRuntimeQueries { return new HumanRuntimeQueries(this.database, projectId => this.expireReservations(projectId)); }

  runtimeMemberships(): RuntimeMembershipQueries { return new RuntimeMembershipQueries(this.database); }

  humanAccounts(): HumanAccountQueries { return new HumanAccountQueries(this.database); }

  /** Synchronous stored credential facts. Call within an admitted core phase in strict mode; never records usage. */
  machineCredentialReader(): MachineCredentialQueries { return new MachineCredentialQueries(this.database); }

  /** Synchronous committed account and grant facts. Call within an admitted core phase in strict mode. */
  accountGrantsReader(): AccountGrantsQueries { return new AccountGrantsQueries(this.database); }

  /**
   * The account administration port of the operations surface (D3-1a) on
   * this owner's core connection: bounded account, token and grant reads,
   * the account's installation role revision, the disable preconditions, and
   * the create and disable transactions; and (D3-1c) one agent token's stored
   * status, whether a token ID or verifier is already bound to any credential,
   * and the token issue and revocation transactions, which re-check
   * their preconditions, write only a verifier and audit. Call
   * within an admitted core phase; validation and every refusal before a
   * commit point belong to the operation.
   */
  accountAdministration() {
    const queries = new AccountAdministrationQueries(this.database);
    return {
      principal: (id: string) => queries.principal(id),
      page: (after: string | null, limit: number, tokens: number) => queries.page(after, limit, tokens),
      account: (id: string, tokens: number) => queries.account(id, tokens),
      grants: (id: string) => queries.grants(id),
      adminRevision: (accountId: string) => new RoleAdministrationQueries(this.database).adminRevision(accountId),
      disableFacts: (id: string) => queries.disableFacts(id),
      create: (id: string, kind: "human" | "agent", at: string, author: AccountAuditAuthor) => queries.create(id, kind, at, author),
      disable: (id: string, change: AccountDisableChange) => queries.disable(id, change),
      agentToken: (accountId: string, tokenId: string) => queries.agentToken(accountId, tokenId),
      tokenBound: (tokenId: string, verifierHash: string) => queries.tokenBound(tokenId, verifierHash),
      issueToken: (input: AccountTokenIssue) => queries.issueToken(input),
      revokeToken: (input: AccountTokenRevocation) => queries.revokeToken(input),
    };
  }

  /**
   * The role administration port of the operations surface (D3-1b) on this
   * owner's core connection: the stored facts of one role change, a bounded
   * page of a project's grantees with its revision, and the grant or
   * revocation transaction, which re-checks every precondition (revision,
   * recipient, scope, cap and the last active admin) and audits. Call within
   * an admitted core phase; validation and every refusal before a commit
   * point belong to the operation.
   */
  roleAdministration() {
    const queries = new RoleAdministrationQueries(this.database);
    return {
      facts: (accountId: string, projectId: string | null, role: string) => queries.facts(accountId, projectId, role),
      page: (projectId: string, after: string | null, limit: number) => queries.page(projectId, after, limit),
      change: (input: RoleChange) => queries.change(input),
    };
  }

  /**
   * The coordination session port (D1c-1) on this owner's core connection:
   * the installation and policy generation rows are bound to, one stored row,
   * the capacity check, and the create, renew, use and close transactions,
   * which re-check the exact row, the policy and the deadlines and throw
   * instead of writing; `expire` deletes the exact row an operation found
   * unusable at `now`, `activate` deletes at `now` every row the activated
   * mode cannot use and then every expired row and elapsed receipt, `sweep`
   * deletes expired rows and elapsed receipts, `counts` reads live rows.
   * `inventory` lists the live rows of the current binding and `invalidate`
   * deletes exactly the open rows bootstrap found to hold invalid credentials,
   * all or nothing (D1c-2 revocation).
   * Reads within an admitted core phase; every write starts outside a
   * transaction and owns its own. Validation, authentication and every
   * refusal before a commit point belong to the operation.
   */
  coordinationSessions(): CoordinationSessionPort {
    const queries = new CoordinationSessionQueries(this.database);
    return {
      policy: () => queries.policy(),
      read: (id: string) => queries.read(id),
      capacity: (row: CoordinationRow, now: number) => queries.capacity(row, now),
      create: (row: CoordinationRow, now: number) => queries.create(row, now),
      renew: (row: CoordinationRow, now: number) => queries.renew(row, now),
      use: (row: CoordinationRow, now: number) => queries.use(row, now),
      close: (row: CoordinationRow, now: number) => queries.close(row, now),
      expire: (row: CoordinationRow, now: number) => queries.expire(row, now),
      activate: (mode: string, now: number) => queries.activate(mode, now),
      sweep: (now: number) => queries.sweep(now),
      counts: (now: number) => queries.counts(now),
      inventory: (now: number) => queries.inventory(now),
      invalidate: (rows: readonly CoordinationRow[]) => queries.invalidate(rows),
    };
  }

  /**
   * Claim slots on the owner's core connection. Call within an admitted phase.
   * Reads retain live observations in memory and persist first expirations.
   * Each mutation owns its transaction, rechecks the slot and records the
   * change in the registration audit except on renewal. The operation owns
   * authorization and all refusals before its commit point.
   */
  claimSlots(): ClaimSlotPort {
    const queries = new ClaimSlotQueries(this.database);
    return {
      readSlot: (registrationId: string, now: number) => queries.readSlot(registrationId, now),
      readClaim: (claimId: string, now: number) => queries.readClaim(claimId, now),
      recheck: (input: ClaimCheckInput) => queries.recheck(input),
      switchWorktree: (input: ClaimSwitchInput) => queries.switchWorktree(input),
      acquire: (input: ClaimAcquireInput) => queries.acquire(input),
      renew: (input: ClaimRenewInput) => queries.renew(input),
      release: (input: ClaimReleaseInput) => queries.release(input),
      forceRelease: (input: ClaimForceReleaseInput) => queries.forceRelease(input),
    };
  }

  /**
   * The step-53 idempotency records on this owner's core connection: the
   * SQLite side of the operations idempotency store. Call within an admitted
   * core phase; only the controller's retention initialization composes it.
   */
  operationIdempotency(): OperationIdempotencyQueries { return new OperationIdempotencyQueries(this.database); }

  /** The canonical path of the owned database file; the fingerprint key file is bound to it. */
  get canonicalDatabasePath(): string { return this.ownedDatabase.canonicalPath; }

  /**
   * Synchronous committed directory facts on this owner's core connection.
   * Call within an admitted core phase in strict mode. String IDs are looked
   * up only in their named namespace; contract validation belongs to the caller.
   */
  projectDirectoryReader() {
    const directory = new ProjectDirectoryQueries(this.database);
    return {
      registration: (id: string) => directory.registration(id as RegistrationId),
      project: (id: string) => directory.project(id as ProjectId),
      projects: () => directory.projects(),
      knowledgeRecord: (projectId: string, kind: KnowledgeRecordKind, id: string) => directory.knowledgeRecord(projectId as ProjectId, kind, id),
    };
  }

  /**
   * Synchronous project and registration facts on this owner's connection.
   * Only first observations of expiry write, in one batch. Call within an admitted
   * core phase in strict mode; validation belongs to the caller.
   */
  projectCatalogReader() {
    const catalog = new ProjectCatalogQueries(this.database, holder => {
      const binding = holder.binding;
      if (binding.kind !== "credential" || (binding.path !== "agent_token" && binding.path !== "provider_session")) return null;
      const session = this.coordinationSessions().read(holder.id);
      if (!session || session.generation !== holder.generation || session.path !== binding.path
        || session.credentialId !== binding.credentialId || session.credentialGeneration !== binding.generation) return null;
      return session.accountId;
    });
    return {
      projects: () => catalog.projects(),
      project: (id: string) => catalog.project(id),
      registrations: (now: string, projectId?: string) => catalog.registrations(now, projectId),
    };
  }

  /**
   * The write port of the operations `knowledge.create_thread` (D2b-2) on this
   * owner's core connection: the project status, the author's principal row,
   * and the thread with its `created` history row in one transaction. Call
   * within an admitted core phase; validation belongs to the caller. Shares no
   * code or idempotency table with the legacy Knowledge write.
   */
  knowledgeThreadWriter() {
    const writer = new KnowledgeThreadWriterQueries(this.database);
    return {
      projectStatus: (projectId: string) => writer.projectStatus(projectId),
      principal: (id: string) => writer.principal(id),
      createThread: (thread: Parameters<KnowledgeThreadWriterQueries["createThread"]>[0], author: Parameters<KnowledgeThreadWriterQueries["createThread"]>[1]) =>
        writer.createThread(thread, author),
    };
  }

  /**
   * The write port of the operations `project.create` and
   * `registration.attach` (D3-3a) on this owner's core connection: the
   * bounded inventory of every registration's port and repository path, the
   * synchronous preflights that return the fixed refusal the write would
   * throw, and the creation (a new Knowledge project at revision 1, with or
   * without a new registration) and attachment (a new registration of an
   * existing active project) transactions, which re-check the preflight, set
   * the parent in the registration's INSERT and audit as the given verified
   * actor. Call within an admitted core phase; validation, authorization, IDs,
   * timestamps and idempotency belong to the operation. It writes no grant
   * and no runtime link.
   */
  projectCreationWriter() {
    const writer = new ProjectCreationQueries(this.database);
    return {
      inventory: () => writer.inventory(),
      preflightCreate: (project: KnowledgeProject, registration: NewRegistration | null) => writer.preflightCreate(project, registration),
      preflightAttach: (projectId: string, registration: NewRegistration) => writer.preflightAttach(projectId, registration),
      create: (project: KnowledgeProject, registration: NewRegistration | null, actor: string) => writer.create(project, registration, actor),
      attach: (projectId: string, registration: NewRegistration, actor: string, now: string) => writer.attach(projectId, registration, actor, now),
    };
  }

  /**
   * The write port of the operations `registration.move` and
   * `registration.detach` (D3-3a) on this owner's core connection: the
   * synchronous preflight that returns the fixed refusal the write would
   * throw (a null destination means detach), the move (a new parent and the
   * next mapping version, compare-and-set on the observed one) and the detach
   * (this store's `removeProject` inside the writer's transaction). Both
   * re-check the preflight in one immediate transaction and audit as the
   * given verified actor. Call within an admitted core phase; validation,
   * authorization, timestamps and idempotency belong to the operation. It
   * writes no grant, project revision or mapping journal row.
   */
  registrationTransitionWriter() {
    const writer = new RegistrationTransitionQueries(this.database, (registrationId, actor, now) => this.removeProject(registrationId, actor, now));
    return {
      preflight: (id: string, expectedMappingVersion: number, destinationProjectId: string | null, now: string): string | null =>
        writer.preflight(id, expectedMappingVersion, destinationProjectId, now),
      move: (id: string, expectedMappingVersion: number, destinationProjectId: string, actor: string, now: string): number =>
        writer.move(id, expectedMappingVersion, destinationProjectId, actor, now),
      detach: (id: string, expectedMappingVersion: number, actor: string, now: string): void => writer.detach(id, expectedMappingVersion, actor, now),
    };
  }

  getPrincipal(id: string): Principal | null {
    return this.identity.getPrincipal(id);
  }

  hasAuthenticationProviderData(): boolean {
    return Boolean(this.database.prepare(`SELECT 1 WHERE
      EXISTS(SELECT 1 FROM authentication_provider_subjects) OR
      EXISTS(SELECT 1 FROM authentication_ba_user) OR EXISTS(SELECT 1 FROM authentication_ba_account) OR
      EXISTS(SELECT 1 FROM authentication_ba_session) OR EXISTS(SELECT 1 FROM authentication_ba_verification)`).get());
  }

  listPrincipals(kind?: Principal["kind"]): Principal[] {
    return this.identity.listPrincipals(kind);
  }

  savePrincipal(principal: Principal, actor: string): void {
    this.identity.savePrincipal(principal, actor);
  }

  getCredentialForAuthentication(id: string): CredentialAuthenticationRecord | null {
    return this.identity.getCredentialForAuthentication(id);
  }

  saveCredential(credential: CredentialAuthenticationRecord, actor: string): void {
    this.identity.saveCredential(credential, actor);
  }

  listPrincipalCredentials(principalId: string): PrincipalCredential[] {
    return this.identity.listPrincipalCredentials(principalId);
  }

  revokeCredential(id: string, revokedAt: string, actor: string): boolean {
    return this.identity.revokeCredential(id, revokedAt, actor);
  }

  recordCredentialUsed(id: string, usedAt: string): void {
    this.identity.recordCredentialUsed(id, usedAt);
  }

  getKnowledgeProject(id: string): KnowledgeProject | null {
    return this.identity.getKnowledgeProject(id);
  }

  saveKnowledgeProject(project: KnowledgeProject, actor: string): void {
    this.identity.saveKnowledgeProject(project, actor);
  }

  getKnowledgeProjectGrant(principalId: string, projectId: string): KnowledgeProjectGrant | null {
    return this.identity.getKnowledgeProjectGrant(principalId, projectId);
  }

  listKnowledgeProjectGrants(principalId: string): KnowledgeProjectGrant[] {
    return this.identity.listKnowledgeProjectGrants(principalId);
  }

  saveKnowledgeProjectGrant(grant: KnowledgeProjectGrant, actor: string): void {
    this.identity.saveKnowledgeProjectGrant(grant, actor);
  }

  getRuntimeDelegation(principalId: string, projectId: string): RuntimeDelegation | null { return this.runtimeAccess.getRuntimeDelegation(principalId, projectId); }
  listRuntimeDelegations(principalId: string): RuntimeDelegation[] { return this.runtimeAccess.listRuntimeDelegations(principalId); }
  saveRuntimeDelegation(delegation: RuntimeDelegation, expectedRevision: number, actor: string): boolean {
    return this.runtimeAccess.saveRuntimeDelegation(delegation, expectedRevision, actor);
  }
  getRuntimeCredentialScope(credentialId: string, projectId: string): RuntimeCredentialScope | null { return this.runtimeAccess.getRuntimeCredentialScope(credentialId, projectId); }
  listRuntimeCredentialScopes(credentialId: string): RuntimeCredentialScope[] { return this.runtimeAccess.listRuntimeCredentialScopes(credentialId); }
  issueScopedCredential(credential: CredentialAuthenticationRecord, scopes: RuntimeCredentialScope[], actor: string): void {
    this.runtimeAccess.issueScopedCredential(credential, scopes, actor);
  }
  rotateScopedCredential(replacedId: string, revokedAt: string, credential: CredentialAuthenticationRecord, scopes: RuntimeCredentialScope[], actor: string): boolean {
    return this.runtimeAccess.rotateScopedCredential(replacedId, revokedAt, credential, scopes, actor);
  }

  getKnowledgeRoleBinding(principalId: string, projectId: string): KnowledgeRoleBinding | null {
    return this.identity.getKnowledgeRoleBinding(principalId, projectId);
  }
  listKnowledgeRoleBindings(principalId: string): KnowledgeRoleBinding[] {
    return this.identity.listKnowledgeRoleBindings(principalId);
  }
  saveKnowledgeRoleBinding(binding: KnowledgeRoleBinding, expectedRevision: number, actor: string): boolean {
    return this.identity.saveKnowledgeRoleBinding(binding, expectedRevision, actor);
  }

  getKnowledgeProjectRuntimeLink(projectId: string): KnowledgeProjectRuntimeLink | null {
    return this.identity.getKnowledgeProjectRuntimeLink(projectId);
  }

  findIdempotentResult<T>(operation: string, context: KnowledgeMutationContext): KnowledgeMutationResult<T> | null {
    return this.knowledge.findIdempotentResult<T>(operation, context);
  }

  hasRuntimeProject(id: string): boolean {
    return this.knowledge.hasRuntimeProject(id);
  }

  getRuntimeLinkOwner(runtimeProjectId: string): string | null {
    return this.knowledge.getRuntimeLinkOwner(runtimeProjectId);
  }


  getMemory(projectId: string, id: string): KnowledgeMemory | null { return this.knowledge.getMemory(projectId, id); }
  getReply(projectId: string, id: string): KnowledgeReply | null { return this.knowledge.getReply(projectId, id); }
  listMemories(projectId: string, limit: number, offset: number, query: string, includeInactive: boolean, taskId?: string): KnowledgePage<KnowledgeMemory> {
    return this.knowledge.listMemories(projectId, limit, offset, query, includeInactive, taskId);
  }
  saveMemory(memory: KnowledgeMemory, expectedRevision: number | null, operation: string, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeMemory> {
    return this.knowledge.saveMemory(memory, expectedRevision, operation, context);
  }
  listSupersededPredecessors(projectId: string, replacementId: string, limit: number): KnowledgePage<KnowledgeMemory> {
    return this.knowledge.listSupersededPredecessors(projectId, replacementId, limit);
  }
  searchKnowledge(projectId: string, limit: number, offset: number, options: KnowledgeSearchOptions): KnowledgePage<KnowledgeSearchHit> {
    return this.knowledge.searchKnowledge(projectId, limit, offset, options);
  }
  saveAttachment(value: KnowledgeAttachment, context: KnowledgeMutationContext, admit?: () => void): KnowledgeMutationResult<KnowledgeAttachment> { return this.knowledge.saveAttachment(value, context, admit); }
  getAttachment(projectId: string, id: string): KnowledgeAttachment | null { return this.knowledge.getAttachment(projectId, id); }
  listAttachments(projectId: string, recordKind: KnowledgeAttachment["recordKind"], recordId: string, limit: number, offset: number): KnowledgePage<KnowledgeAttachment> { return this.knowledge.listAttachments(projectId, recordKind, recordId,limit,offset); }
  attachmentBytesForProject(projectId: string): number { return this.knowledge.attachmentBytesForProject(projectId); }
  attachmentCountForProject(projectId: string): number { return this.knowledge.attachmentCountForProject(projectId); }
  attachmentLargestFileForProject(projectId: string): number { return this.knowledge.attachmentLargestFileForProject(projectId); }
  attachmentTargetExists(projectId: string, kind: KnowledgeAttachment["recordKind"], id: string): boolean { return this.knowledge.attachmentTargetExists(projectId,kind,id); }

  listKnowledgeProjects(grants: Array<{ projectId: string; permissions: KnowledgePermission[] }> | null, limit: number, offset: number): KnowledgePage<KnowledgeProjectSummary> {
    return this.knowledge.listKnowledgeProjects(grants, limit, offset);
  }

  createTask(task: KnowledgeTask, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeTask> {
    return this.knowledge.createTask(task, context);
  }

  listThreads(projectId: string, limit: number, offset: number, filters?: KnowledgeFilters): KnowledgePage<KnowledgeThread> {
    return this.knowledge.listThreads(projectId, limit, offset, filters);
  }

  getThread(projectId: string, id: string): KnowledgeThread | null {
    return this.knowledge.getThread(projectId, id);
  }

  listReplies(projectId: string, threadId: string, limit: number, offset: number, targetReplyId?: string): KnowledgeReplyPage {
    return this.knowledge.listReplies(projectId, threadId, limit, offset, targetReplyId);
  }

  listRelations(projectId: string, recordKind: KnowledgeRelation["sourceKind"], recordId: string, limit: number, offset: number): KnowledgePage<KnowledgeRelation> {
    return this.knowledge.listRelations(projectId, recordKind, recordId, limit, offset);
  }

  relationDestinations(projectId: string, endpoints: Array<{kind: KnowledgeRelation["sourceKind"]; id: string}>): Array<KnowledgeRelationDestination | null> {
    return this.knowledge.relationDestinations(projectId, endpoints);
  }

  getTask(projectId: string, id: string): KnowledgeTask | null {
    return this.knowledge.getTask(projectId, id);
  }

  listTasks(projectId: string, limit: number, offset: number, filters?: KnowledgeFilters): KnowledgeTaskPage<KnowledgeTask> {
    return this.knowledge.listTasks(projectId, limit, offset, filters);
  }

  listHistory(projectId: string, recordKind: KnowledgeHistoryEntry["recordKind"], recordId: string, limit: number, offset: number, includeComparison = false): KnowledgePage<KnowledgeHistoryEntry> {
    return this.knowledge.listHistory(projectId, recordKind, recordId, limit, offset, includeComparison);
  }

  createThread(thread: KnowledgeThread, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeThread> {
    return this.knowledge.createThread(thread, context);
  }

  createReply(reply: KnowledgeReply, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeReply> {
    return this.knowledge.createReply(reply, context);
  }

  createTaskFromThread(task: KnowledgeTask, relation: KnowledgeRelation, context: KnowledgeMutationContext): KnowledgeMutationResult<{ task: KnowledgeTask; relation: KnowledgeRelation }> {
    return this.knowledge.createTaskFromThread(task, relation, context);
  }

  updateTask(task: KnowledgeTask, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeTask> {
    return this.knowledge.updateTask(task, expectedRevision, context);
  }

  getTaskStateJson(projectId: string, taskId: string): string | null | undefined {
    return this.knowledge.getTaskStateJson(projectId, taskId);
  }

  updateTaskState(task: KnowledgeTask, state: TaskCurrentState, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<{ task: KnowledgeTask; state: TaskCurrentState }> {
    return this.knowledge.updateTaskState(task, state, expectedRevision, context);
  }

  taskStateFacts(projectId: string, task: KnowledgeTask, state: TaskCurrentState): TaskStateFacts {
    return this.knowledge.taskStateFacts(projectId, task, state);
  }

  taskSystemFacts(projectId: string, taskId: string): KnowledgeTaskStateView["systemFacts"] {
    return this.knowledge.taskSystemFacts(projectId, taskId);
  }

  taskChangedOnlyByState(projectId: string, taskId: string, sinceRevision: number): boolean {
    return this.knowledge.taskChangedOnlyByState(projectId, taskId, sinceRevision);
  }

  updateKnowledgeProject(project: KnowledgeProject, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeProject> {
    return this.knowledge.updateKnowledgeProject(project, expectedRevision, context);
  }

  setKnowledgeProjectRuntimeLink(link: KnowledgeProjectRuntimeLink, expectedRevision: number, context: KnowledgeMutationContext): KnowledgeMutationResult<KnowledgeRuntimeLinkResult> {
    return this.knowledge.setKnowledgeProjectRuntimeLink(link, expectedRevision, context);
  }

  getRemoteProjectIdentity(id: string): RemoteProjectIdentity | null {
    return this.remoteVerification.getRemoteProjectIdentity(id);
  }

  saveRemoteProjectIdentity(project: RemoteProjectIdentity, actor: string): void {
    this.remoteVerification.saveRemoteProjectIdentity(project, actor);
  }

  getRemoteWorker(id: string): RemoteWorkerRegistration | null {
    return this.remoteVerification.getRemoteWorker(id);
  }

  saveRemoteWorker(worker: RemoteWorkerRegistration, actor: string): void {
    this.remoteVerification.saveRemoteWorker(worker, actor);
  }

  getRemotePrincipalProjectGrant(principalId: string, projectId: string): RemotePrincipalProjectGrant | null {
    return this.remoteVerification.getRemotePrincipalProjectGrant(principalId, projectId);
  }

  saveRemotePrincipalProjectGrant(grant: RemotePrincipalProjectGrant, actor: string): void {
    this.remoteVerification.saveRemotePrincipalProjectGrant(grant, actor);
  }

  getRemoteWorkerProjectGrant(workerId: string, projectId: string): RemoteWorkerProjectGrant | null {
    return this.remoteVerification.getRemoteWorkerProjectGrant(workerId, projectId);
  }

  saveRemoteWorkerProjectGrant(grant: RemoteWorkerProjectGrant, actor: string): void {
    this.remoteVerification.saveRemoteWorkerProjectGrant(grant, actor);
  }

  findRemoteVerificationRequestByIdempotency(principalId: string, idempotencyKey: string): RemoteVerificationRequest | null {
    return this.remoteVerification.findRemoteVerificationRequestByIdempotency(principalId, idempotencyKey);
  }

  createOrReplayRemoteVerificationRequest(request: RemoteVerificationRequest): RemoteVerificationRequest {
    return this.remoteVerification.createOrReplayRemoteVerificationRequest(request);
  }

  getRemoteVerificationRequest(id: string): RemoteVerificationRequest | null {
    return this.remoteVerification.getRemoteVerificationRequest(id);
  }

  getRemoteVerificationAttempt(id: string): RemoteVerificationAttempt | null {
    return this.remoteVerification.getRemoteVerificationAttempt(id);
  }

  findRemoteVerificationAttemptForRequest(requestId: string): RemoteVerificationAttempt | null {
    return this.remoteVerification.findRemoteVerificationAttemptForRequest(requestId);
  }

  createOrReplayRemoteVerificationAttempt(attempt: RemoteVerificationAttempt): RemoteVerificationAttempt | null {
    return this.remoteVerification.createOrReplayRemoteVerificationAttempt(attempt);
  }

  updateRemoteVerificationAttempt(
    attempt: RemoteVerificationAttempt,
    expectedVersion: number,
    requestPhase: RemoteVerificationRequestPhase,
  ): boolean {
    return this.remoteVerification.updateRemoteVerificationAttempt(attempt, expectedVersion, requestPhase);
  }

  markRemoteVerificationAttemptsUncertain(observedAt: string): number {
    return this.remoteVerification.markRemoteVerificationAttemptsUncertain(observedAt);
  }

  getWorktreeStorage(projectId: string, worktreePath: string): WorktreeStorageSnapshot | null {
    return this.storage.getWorktreeStorage(projectId, worktreePath);
  }

  saveWorktreeStorage(sample: WorktreeStorageSample): void {
    return this.storage.saveWorktreeStorage(sample);
  }

  recordProjectEvent(projectId: string, eventType: string, actor: string, details: unknown): void {
    this.audit(projectId, eventType, actor, details);
  }

  listWorktreeLaunches(projectId: string): Record<string, string> {
    // Audit retention is bounded here; absent evidence is unknown, never "never run".
    const rows = this.database.prepare(`
      SELECT details_json, created_at FROM audit_events
      WHERE project_id = ? AND event_type = 'worktree.launched'
      ORDER BY id DESC LIMIT 2000
    `).all(projectId) as Array<{ details_json: string; created_at: string }>;
    const launches: Record<string, string> = Object.create(null);
    for (const row of rows) {
      const details = JSON.parse(row.details_json) as { worktreePath?: string };
      if (typeof details.worktreePath === "string" && !launches[details.worktreePath]) launches[details.worktreePath] = row.created_at;
    }
    return launches;
  }

  getActiveReservation(projectId: string): Reservation | null {
    if (this.schemaVersion() >= 61) return this.getEffectiveReservation(projectId, new Date().toISOString());
    this.expireReservations(projectId);
    const row = this.database.prepare(`
      SELECT id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
             maximum_expires_at, token_hash, idempotency_key, released_at, principal_id, credential_id
      FROM reservations WHERE project_id = ? AND released_at IS NULL
    `).get(projectId) as ReservationRow | undefined;
    return row ? this.projectReservation(row) : null;
  }

  getEffectiveReservation(projectId: string, observedAt: string): Reservation | null {
    if (this.schemaVersion() >= 61) {
      // Compatibility for cache, test and configuration callers that only
      // understand reservation presence. No usable ID, owner or session.
      const slot = this.claimSlots().readSlot(projectId, Date.parse(observedAt));
      if (slot?.legacyOccupied) throw new ReservationError("claim_stale", "Unexpected legacy reservation.");
      if (!slot?.claim) return null;
      return { id: "claimed", projectId, worktreePath: slot.claim.worktreePath, kind: "agent", owner: "claimed",
        reason: null, createdAt: "1970-01-01T00:00:00.000Z", expiresAt: null, maximumExpiresAt: null };
    }
    const row = this.database.prepare(`
      SELECT id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
             maximum_expires_at, token_hash, idempotency_key, released_at, principal_id, credential_id
      FROM reservations
      WHERE project_id = ? AND released_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?)
    `).get(projectId, observedAt) as ReservationRow | undefined;
    const reservation = row ? this.projectReservation(row) : null;
    return reservation && (reservation.expiresAt === null || reservation.expiresAt > observedAt) ? reservation : null;
  }

  private projectReservation(row: ReservationRow): Reservation {
    const human = this.humanRuntime().lease(row.id);
    return human ? human.reservation : this.providerBound(row.id) ? { ...mapReservation(row), expiresAt: "1970-01-01T00:00:00.000Z", maximumExpiresAt: "1970-01-01T00:00:00.000Z" } : mapReservation(row);
  }
  private providerBound(id: string): boolean {
    return !!this.database.prepare("SELECT 1 FROM reservations WHERE id=? AND provider_bound=1").get(id);
  }

  /** Only versioned baseline fixtures can still exercise the historical writes. */
  private assertLegacyReservations(): void {
    if (this.schemaVersion() >= 61) throw new ReservationError("claim_stale", "Legacy reservations are retired.");
  }

  acquireReservation(input: ReservationRequest): Reservation {
    this.assertLegacyReservations();
    return this.database.transaction(() => {
      this.expireReservations(input.projectId);
      if (input.kind === "agent") {
        if (!input.ttlSeconds || input.ttlSeconds < 30) {
          throw new Error("Dzierżawa agenta musi trwać co najmniej 30 sekund.");
        }
        if (!input.maximumLifetimeSeconds || input.maximumLifetimeSeconds < input.ttlSeconds) {
          throw new Error("Maksymalny czas dzierżawy nie może być krótszy od jej czasu początkowego.");
        }
        if (!input.leaseTokenHash || !input.idempotencyKey) {
          throw new Error("Dzierżawa agenta wymaga tokenu i klucza idempotencji.");
        }
        const repeated = this.database.prepare(`
          SELECT id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
                 maximum_expires_at, token_hash, idempotency_key, released_at, principal_id, credential_id, request_fingerprint
          FROM reservations
          WHERE owner = ? AND idempotency_key = ? AND kind = 'agent' AND released_at IS NULL
        `).get(input.owner, input.idempotencyKey) as ReservationRow | undefined;
        if (repeated) {
          if (
            repeated.project_id !== input.projectId
            || repeated.worktree_path !== input.worktreePath
            || !equalHash(repeated.token_hash, input.leaseTokenHash)
            || !equalBinding(repeated, input.binding)
            || (repeated.request_fingerprint ?? null) !== (input.requestFingerprint ?? null)
          ) {
            throw new ReservationError("idempotency_conflict", "Klucz idempotencji jest już używany przez inną dzierżawę.");
          }
          return mapReservation(repeated);
        }
      }
      const active = this.getActiveReservation(input.projectId);
      if (active) throw new ReservationError("claim_conflict", `Projekt jest zablokowany przez ${active.owner}.`);
      const createdAt = new Date().toISOString();
      const expiresAt = input.kind === "agent"
        ? new Date(Date.now() + input.ttlSeconds! * 1000).toISOString()
        : null;
      const maximumExpiresAt = input.kind === "agent"
        ? new Date(Date.now() + input.maximumLifetimeSeconds! * 1000).toISOString()
        : null;
      const reservation: Reservation = {
        id: randomUUID(),
        projectId: input.projectId,
        worktreePath: input.worktreePath,
        kind: input.kind,
        owner: input.owner,
        reason: input.reason ?? null,
        createdAt,
        expiresAt,
        maximumExpiresAt,
      };
      this.database.prepare(`
        INSERT INTO reservations (
          id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
          maximum_expires_at, token_hash, idempotency_key, principal_id, credential_id, request_fingerprint
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reservation.id,
        reservation.projectId,
        reservation.worktreePath,
        reservation.kind,
        reservation.owner,
        reservation.reason,
        reservation.createdAt,
        reservation.expiresAt,
        reservation.maximumExpiresAt,
        input.leaseTokenHash ?? null,
        input.idempotencyKey ?? null,
        input.kind === "agent" ? input.binding?.principalId ?? null : null,
        input.kind === "agent" ? input.binding?.credentialId ?? null : null,
        input.requestFingerprint ?? null,
      );
      this.audit(input.projectId, "reservation.acquired", input.owner, reservation);
      return reservation;
    })();
  }

  authorizeReservation(projectId: string, owner: string, leaseTokenHash?: string, binding?: ReservationBinding | null): Reservation | null {
    const reservation = this.getActiveReservation(projectId);
    if (!reservation) return null;
    this.assertLegacyReservations();
    const row = this.activeReservationRow(projectId)!;
    if (this.providerBound(row.id)) throw new ReservationError("claim_stale", "Provider-bound claim requires its original human session.");
    if (reservation.owner !== owner) throw new ReservationError("claim_stale", `Projekt jest zablokowany przez ${reservation.owner}.`);
    if (reservation.kind === "agent" && (!leaseTokenHash || !equalHash(row.token_hash, leaseTokenHash) || !equalBinding(row, binding))) {
      throw new ReservationError("claim_stale", "Nieprawidłowy token dzierżawy agenta.");
    }
    return reservation;
  }

  renewAgentReservation(
    projectId: string,
    reservationId: string,
    owner: string,
    leaseTokenHash: string,
    ttlSeconds: number,
    binding?: ReservationBinding | null,
  ): Reservation {
    this.assertLegacyReservations();
    return this.database.transaction(() => {
      if (ttlSeconds < 30) throw new Error("Dzierżawa agenta musi trwać co najmniej 30 sekund.");
      this.expireReservations(projectId);
      const row = this.activeReservationRow(projectId);
      if (!row || row.id !== reservationId) throw new Error("Dzierżawa agenta wygasła lub nie istnieje.");
      if (row.kind !== "agent" || row.owner !== owner || !equalHash(row.token_hash, leaseTokenHash) || !equalBinding(row, binding)) {
        throw new Error("Nieprawidłowy token dzierżawy agenta.");
      }
      const maximum = new Date(row.maximum_expires_at!).getTime();
      const expiresAt = new Date(Math.min(Date.now() + ttlSeconds * 1000, maximum)).toISOString();
      if (new Date(expiresAt).getTime() <= Date.now()) throw new Error("Dzierżawa agenta osiągnęła maksymalny czas życia.");
      this.database.prepare("UPDATE reservations SET expires_at = ? WHERE id = ?").run(expiresAt, row.id);
      this.audit(projectId, "reservation.renewed", owner, { id: row.id, expiresAt });
      return { ...mapReservation(row), expiresAt };
    })();
  }

  releaseAgentReservation(projectId: string, reservationId: string, owner: string, leaseTokenHash: string, binding?: ReservationBinding | null): void {
    this.assertLegacyReservations();
    this.database.transaction(() => {
      this.expireReservations(projectId);
      const row = this.activeReservationRow(projectId);
      if (!row || row.id !== reservationId) return;
      if (row.kind !== "agent" || row.owner !== owner || !equalHash(row.token_hash, leaseTokenHash) || !equalBinding(row, binding)) {
        throw new Error("Nieprawidłowy token dzierżawy agenta.");
      }
      this.releaseRow(row, owner, false);
    })();
  }

  releaseReservation(projectId: string, owner: string, force = false): void {
    this.assertLegacyReservations();
    this.database.transaction(() => {
      this.expireReservations(projectId);
      const active = this.getActiveReservation(projectId);
      if (!active) return;
      if (!force && this.providerBound(active.id)) throw new ReservationError("claim_stale", "Provider-bound claim requires its original human session.");
      if (!force && active.kind === "agent") throw new Error("Dzierżawę agenta może zdjąć tylko jej właściciel lub człowiek przez force release.");
      if (!force && active.owner !== owner) throw new Error("Tylko właściciel może zdjąć tę blokadę.");
      const row = this.activeReservationRow(projectId)!;
      this.releaseRow(row, owner, force);
    })();
  }

  /**
   * Storage port for an optional authentication provider: exclusive borrows of
   * this connection, never a second connection. Closing the store invalidates it.
   */
  authenticationProviderStorage(): AuthenticationProviderStorage {
    const connection = this.connection, database = this.database;
    return {
      storageRevision: AUTHENTICATION_PROVIDER_STORAGE_REVISION,
      borrow: (operation, options) => connection.borrow(operation, options),
      runControllerOperation: operation => connection.runControllerOperation(operation),
      operationActive: () => connection.providerOperationActive(),
      drain: timeoutMs => connection.drainProviders(timeoutMs),
      createProviderConnection: () => connection.createProviderConnection(),
      subjects: providerId => new AuthenticationProviderQueries(database, providerId),
      available: () => { const state = connection.snapshot(); return state.state === "open" && !state.draining; },
      currentSession: (providerId, sessionId) => new AuthenticationProtectionQueries(database, providerId).sessionState(sessionId),
      issuanceState: sessionId => this.admission.run(() => new AuthenticationSessionIssuanceQueries(database).state(sessionId), { reserved: true }),
      sessionRecoveryComplete: () => this.sessionsRecovered,
      sessionIssuance: () => new AuthenticationSessionIssuanceQueries(database),
      protection: (providerId, limits, issuance) => new AccountProtection(new AuthenticationProtectionQueries(database, providerId), limits, issuance),
    };
  }

  get databaseProvenance(): DatabaseProvenance { return this.ownedDatabase.provenance; }

  /**
   * The ordinary-restart recovery of this owner's lifetime, before any issuer can
   * exist. It runs once however often it is called, so a later runtime can never
   * read another runtime's live `pending` rows as a dead process's leftovers.
   * The external fence is checked before writes and on every SQL execution. A restored
   * owner reaches this point only with a durable protected quarantine receipt.
   * Historical provenance remains unchanged; this is acknowledgement, not erasure.
   */
  recoverIssuedSessions(policy: SessionRowPolicy): Promise<void> {
    const validated = validateSessionRowPolicy(policy);
    this.sessionRecovery ??= recoverIssuedSessions({ provenance: this.securityFence.sessionRecoveryProvenance(this.ownedDatabase.provenance), policy: validated, store: new AuthenticationSessionIssuanceQueries(this.database),
      run: operation => this.admission.run(operation), now: () => new Date().toISOString() }).then(() => { this.sessionsRecovered = true; });
    return this.sessionRecovery;
  }

  close(): void {
    try { this.connection?.close(); } finally { this.ownedDatabase.close(); }
  }

  private expireReservations(projectId: string): void {
    this.database.transaction(() => {
      const now = new Date().toISOString();
      const expired = this.database.prepare(`
        SELECT id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
               maximum_expires_at, token_hash, idempotency_key, released_at, principal_id, credential_id
        FROM reservations
        WHERE project_id = ? AND released_at IS NULL AND (
          (expires_at IS NOT NULL AND expires_at <= ?) OR (provider_bound=1 AND NOT EXISTS
          (SELECT 1 FROM human_runtime_leases h WHERE h.reservation_id=reservations.id AND h.expires_at>?)))
      `).all(projectId, now, now) as ReservationRow[];
      for (const row of expired) {
        this.database.prepare(`
          UPDATE reservations SET released_at = ?, released_by = 'system:expiry' WHERE id = ?
        `).run(now, row.id);
        this.audit(projectId, "reservation.expired", "system:expiry", { id: row.id });
      }
    })();
  }

  private activeReservationRow(projectId: string): ReservationRow | undefined {
    return this.database.prepare(`
      SELECT id, project_id, worktree_path, kind, owner, reason, created_at, expires_at,
             maximum_expires_at, token_hash, idempotency_key, released_at, principal_id, credential_id
      FROM reservations WHERE project_id = ? AND released_at IS NULL
    `).get(projectId) as ReservationRow | undefined;
  }

  private releaseRow(row: ReservationRow, owner: string, force: boolean): void {
    this.database.prepare(`
      UPDATE reservations SET released_at = ?, released_by = ? WHERE id = ?
    `).run(new Date().toISOString(), owner, row.id);
    this.audit(row.project_id, force ? "reservation.force_released" : "reservation.released", owner, { id: row.id });
  }

  private audit(projectId: string, eventType: string, actor: string, details: unknown): void {
    this.database.prepare(`
      INSERT INTO audit_events(project_id, event_type, actor, details_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(projectId, eventType, actor, JSON.stringify(details), new Date().toISOString());
  }
}

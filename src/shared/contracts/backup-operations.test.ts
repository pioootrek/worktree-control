import { describe, expect, it } from "vitest";
import { backupMutationIds, backupOfflineOnlyIds, backupOperationIds, isBackupOperationId, parseBackupInput, RESTORE_CONFIRMATION, type BackupOperationId } from "./backup-operations";

const COPY = "backup-3b241101-e2bb-4255-8caf-4136c566a962", OPERATION = "3b241101-e2bb-4255-8caf-4136c566a962", FROM = "a".repeat(64);
const confirmation = RESTORE_CONFIRMATION;
const valid: Record<BackupOperationId, unknown[]> = {
  "backup.overview": [{}], "backup.monitor": [{}], "backup.remote_status": [{}],
  "backup.create": [{}, { destinationId: "default" }, { path: "/srv/copies/one" }],
  "backup.preview": [{ backupId: COPY }], "backup.remote_reupload": [{ backupId: COPY }],
  "backup.restore": [{ backupId: COPY, confirmation }, { path: "/srv/copies/one", confirmation }],
  "backup.status": [{ operationId: OPERATION }, { idempotencyKey: "key-1", request: "create" }, { idempotencyKey: "a:b.c_d", request: "restore" }],
  "backup.remote_retry": [{ backupId: COPY, generation: 1 }, { backupId: COPY, generation: Number.MAX_SAFE_INTEGER }],
  "backup.remote_rebind": [{ from: FROM, targetConfigPath: "/etc/restic.json", generation: 1 }],
};
const invalid: Partial<Record<BackupOperationId, unknown[]>> = {
  "backup.create": [{ destinationId: "other" }, { destinationId: "default", path: "/srv/one" }, { path: "relative" }, { path: "/" }, { path: "/srv/\u0000one" }, { path: "/srv/\none" }, { path: `/${"a".repeat(4096)}` }, { path: null }],
  "backup.preview": [{}, { backupId: "../../etc" }, { backupId: `${COPY}/..` }, { backupId: OPERATION }],
  "backup.restore": [{ backupId: COPY }, { confirmation }, { backupId: COPY, path: "/srv/one", confirmation }, { backupId: COPY, confirmation: "yes" }, { backupId: COPY, confirmation: true }, { path: "one", confirmation }],
  "backup.status": [{}, { operationId: "1" }, { operationId: OPERATION, idempotencyKey: "k", request: "create" }, { operationId: OPERATION, request: "create" }, { idempotencyKey: "k" }, { request: "create" }, { idempotencyKey: "k", request: "retry" }, { idempotencyKey: "", request: "create" }, { idempotencyKey: "a b", request: "create" }, { idempotencyKey: "a".repeat(129), request: "create" }],
  "backup.remote_reupload": [{}, { backupId: "x" }],
  "backup.remote_retry": [{ backupId: COPY }, { backupId: COPY, generation: 0 }, { backupId: COPY, generation: 1.5 }, { backupId: COPY, generation: "1" }, { backupId: COPY, generation: Number.MAX_SAFE_INTEGER + 1 }],
  "backup.remote_rebind": [{ from: FROM, generation: 1 }, { from: FROM.toUpperCase(), targetConfigPath: "/etc/restic.json", generation: 1 }, { from: FROM.slice(1), targetConfigPath: "/etc/restic.json", generation: 1 }, { from: FROM, targetConfigPath: "restic.json", generation: 1 }, { from: FROM, targetConfigPath: "/etc/restic.json", generation: 0 }],
};
const refused = (id: BackupOperationId, input: unknown) => { let error: unknown; try { parseBackupInput(id, input); } catch (caught) { error = caught; } return error; };

describe("the inputs of the installation backups", () => {
  it("lists every operation once, its mutations and the one that needs the lock", () => {
    expect([...backupOperationIds].sort()).toEqual(Object.keys(valid).sort());
    expect([...backupMutationIds].sort()).toEqual(["backup.create", "backup.remote_rebind", "backup.remote_retry", "backup.remote_reupload", "backup.restore"]);
    expect(backupOfflineOnlyIds).toEqual(["backup.remote_rebind"]);
    for (const id of ["toString", "__proto__", "backup.delete", "", null, 1]) expect(isBackupOperationId(id)).toBe(false);
  });
  it.each(backupOperationIds.flatMap(id => valid[id].map(input => [id, input] as const)))("%s accepts %j", (id, input) => { expect(parseBackupInput(id, input)).toEqual(input); });
  it.each(backupOperationIds.flatMap(id => (invalid[id] ?? []).map(input => [id, input] as const)))("%s refuses %j", (id, input) => { expect(refused(id, input)).toEqual(new Error("invalid_backup_input")); });
  it.each(backupOperationIds)("%s takes no principal, credential, key or unknown field, and nothing but a plain object", id => {
    const base = valid[id][0] as object;
    for (const field of ["owner", "actor", "accountId", "principal", "token", "local", "key", "force"]) expect(refused(id, { ...base, [field]: "x" }), field).toEqual(new Error("invalid_backup_input"));
    for (const input of [null, undefined, [], "x", 1, [base]]) expect(refused(id, input)).toEqual(new Error("invalid_backup_input"));
  });
  it("answers one fixed code, never the input or the exception of a hostile one", () => {
    const secret = "/home/secret-user/copies";
    const hostile = new Proxy({}, { ownKeys() { throw new Error(secret); }, getPrototypeOf() { throw new Error(secret); } });
    for (const input of [hostile, { path: secret, extra: secret }, Object.defineProperty({}, "path", { enumerable: true, get() { throw new Error(secret); } })]) {
      const error = refused("backup.create", input) as Error; expect(error.message).toBe("invalid_backup_input"); expect(error.cause).toBeUndefined();
    }
    expect(refused("backup.unknown" as BackupOperationId, {})).toEqual(new Error("invalid_backup_input"));
  });
});

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { backupOwnerPermitted } from "@/server/bootstrap/backups";
import { SqliteStateStore } from "@/server/sqlite-store";
import { BackupOperations, backupPolicySchema, recoverBackupHandoff, RestoreOperations, type BackupOwner } from "../index";

/** Accepts, launches and carries out one restore (or, in `recover` mode, the recovery of one) and stops for good at `point`. */
const [root, point, input] = process.argv.slice(2) as [string, string, string];
const { owner, mode, backupId, recover } = JSON.parse(input) as { owner: BackupOwner; mode: "token" | "better-auth"; backupId: string; recover?: boolean };
const database = join(root, "state.sqlite3"), attachments = join(root, "attachments");
const policy = backupPolicySchema.parse({ directory: join(root, "copies"), uiActions: ["create", "restore"] });
function hold(reached: string) {
  if (reached !== point) return;
  process.send?.({ point });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
const payload = (path: string) => JSON.parse(fs.readFileSync(path, "utf8")).payload;
const rename = fs.renameSync, link = fs.linkSync;
fs.linkSync = (from, to) => { link(from, to); if (String(to).includes(".restore-requests/")) hold("request-linked"); };
fs.renameSync = (from, to) => {
  const source = String(from), target = String(to);
  const record = target.endsWith("/handoff.json") || target.endsWith("/journal.json") || target.includes(".restore-requests/") ? payload(source) : null;
  if (target.endsWith("/handoff.json")) hold(`before-${record.state}`);
  if (target.endsWith("/journal.json") && record.state === "verified") hold("before-restore-verified");
  if (target.includes(".restore-requests/") && record.state === "verified") hold("before-receipt");
  rename(from, to);
  if (target.includes(".restore-requests/")) hold(`request-${record.state}`);
  if (target.endsWith("/handoff.json")) hold(record.state);
  if (target === `${database}.restore`) hold("published");
  if (target.endsWith("/journal.json") && record.intent !== null) hold("restore-intent");
  if (target.endsWith("/journal.json") && record.state === "verified") hold("restore-verified");
  if (source.endsWith("/previous/0") || target.endsWith("/previous/0")) hold("old-database-moved");
  if (source.endsWith("/new/state.sqlite3") && target === database) hold("database-swapped");
  if (source.endsWith("/new/attachments") && target === attachments) hold("attachments-swapped");
};
syncBuiltinESMExports();
if (recover) {
  recoverBackupHandoff(database, attachments, policy);
} else {
  const store = new SqliteStateStore(database);
  let maintenance = false;
  const backups = new BackupOperations(policy, { databasePath: database, attachmentDirectory: attachments, applicationVersion: "fixture", source: store, estimateBytes: () => store.backupEstimateBytes(), permitted: backupOwnerPermitted(store, () => mode), maintenance: () => maintenance });
  const restores = new RestoreOperations(backups, database, attachments, {
    authentication: () => store.getAuthenticationPolicy(), executionMode: () => mode, enterMaintenance: () => { maintenance = true; },
    restart: async execute => { await backups.close(); store.close(); execute(); hold("receipt"); },
    refused: (_operationId, reason) => { throw new Error(`refused: ${reason}`); }, failure: error => { throw error; },
  });
  await restores.accept({ owner, backupId, key: "crash-restore" }, async () => {});
  restores.launch();
}

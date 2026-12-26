import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { BackupOperations, backupPolicySchema, UserSchedules, userBackupPolicySchema } from "../index";

const root = process.argv[2]!, boundary = process.argv[3]!;
let now = Date.now();
const backups = new BackupOperations(backupPolicySchema.parse({}), { databasePath: join(root, "state.sqlite3"), attachmentDirectory: join(root, "attachments"), applicationVersion: "test", source: { backup: async () => {} }, estimateBytes: () => 1, permitted: () => true, maintenance: () => false, clock: () => now });
const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: ["project"], targets: [{ id: "local", directory: join(root, "exports") }], minIntervalSeconds: 60 });
const schedules = new UserSchedules(policy, backups, { refusal: () => null, exportDiscussions: () => ({ project: { id: "project", name: "Fixture" }, threads: [], replies: [] }), clock: () => now });
schedules.saveSchedule({ projectId: "project", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 1, retainDays: 1 }, { owner: { kind: "account", accountId: "owner" } }, () => {});
const rename = fs.renameSync, link = fs.linkSync, remove = fs.rmSync;
const kill = () => process.kill(process.pid, "SIGKILL");
fs.renameSync = (...args) => { rename(...args); if (boundary === "staged" && String(args[1]).endsWith(".partial")) kill(); };
fs.linkSync = (...args) => { link(...args); if (boundary === "published" && String(args[1]).includes("user-export-")) kill(); };
fs.rmSync = (...args) => { remove(...args); if (boundary === "unlinked" && String(args[0]).endsWith(".partial")) kill(); };
syncBuiltinESMExports();
now += 60_000; schedules.tick(); await backups.drain();
throw new Error("Crash boundary was not reached.");

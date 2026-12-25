import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { OwnedSqliteDatabase, SqliteStateStore } from "../index";
import { acquireControllerLock } from "../../../controller-lock";
import { AuthenticationService } from "../../../modules/authentication";
import { IdentityService } from "../../../modules/identity";
import { calculateHubImportPlanHash, executeLocalHubImport, exportKnowledgeProject, importKnowledgeProject, type HubImportPlan, type KnowledgeTask } from "../../../modules/knowledge";
import { createAttachment } from "./attachment-content-fixture";
import { knowledgeContent, type ContentAuthor } from "./knowledge-content-fixture";

const [root, operation, point] = process.argv.slice(2), database = join(root, "state.sqlite3"), attachments = join(root, "attachments");
const owned = new OwnedSqliteDatabase(database, true, undefined, { ordinary: true }), store = new SqliteStateStore(database, owned);
// A fresh installation in token mode: the installation token is the only
// authority that creates projects and imports, as on a real first run.
const authentication = new AuthenticationService(store), token = authentication.generateToken("fixture").token;
const identity = new IdentityService(store, undefined, undefined, undefined, authentication), installation = authentication.authenticateInstallation(token)!;
const project = identity.createKnowledgeProject({ name: "Original" }, installation);
// The task and the upload are written through the Knowledge content and
// attachment operations, as the operations runner would after authorizing the
// installation.
const author: ContentAuthor = { principalId: installation.principalId, authenticationMethod: "installation_token" };
const task = knowledgeContent(store, { author })
  .run<{ value: KnowledgeTask }>("create_task", { projectId: project.id, title: "Target", description: "Test", priority: "later" }).value;
const bytes = Buffer.from("process interruption attachment"), sha256 = createHash("sha256").update(bytes).digest("hex");
const upload = () => createAttachment(store, attachments, author, { projectId: project.id, recordKind: "task", recordId: task.id, filename: "proof.txt", mediaType: "text/plain", data: bytes });
let run: () => unknown = upload;
if (operation === "hub") {
  const plan: HubImportPlan = {
    formatVersion: 1, mappingVersion: 2, planId: "", planHash: "",
    source: { sourceId: "fixture", repository: "/isolated", commit: "d".repeat(40), backlogPath: "docs/backlog" },
    validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] },
    counts: { files: 2, bytes: bytes.length, tasks: 0, embeddedNotes: 0, done: 0, notes: 1, attachments: 1, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0, mapped: 2, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 },
    mappings: [
      { sourcePath: "docs/backlog/notes/NOTE-one/note.json", sourceKind: "note", targetKind: "memory", legacyId: "NOTE-one", disposition: "mapped", sourceSha256: "a".repeat(64), size: 1, mappedFields: [], sourceOnlyFields: [], originalPayload: { id: "NOTE-one", title: "Imported", body: "Body" } },
      { sourcePath: "docs/backlog/notes/NOTE-one/proof.txt", sourceKind: "attachment", targetKind: "attachment", legacyId: null, disposition: "mapped", sourceSha256: sha256, size: bytes.length, mappedFields: [], sourceOnlyFields: [] },
    ], missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false },
  };
  plan.planHash = calculateHubImportPlanHash(plan); plan.planId = `hub:fixture:${plan.source.commit}:${plan.planHash.slice(0, 16)}`;
  fs.writeFileSync(join(root, "plan.json"), JSON.stringify(plan), { mode: 0o600 });
  // The offline operator path of `knowledge execute-import`: the reserved
  // operator under the real controller lock of this isolated root, acquired
  // before the filesystem boundary is patched. The process dies holding it, so
  // the parent's resumption has to replace the stale lock record.
  const lock = acquireControllerLock(join(root, "state", "controller.lock"));
  run = () => executeLocalHubImport(store, lock, { plan, targetProjectId: "imported", targetProjectName: "Imported", attachmentDirectory: attachments, batchId: "crash-batch" }, undefined, plan => plan, () => bytes);
} else if (operation === "project") {
  upload();
  await exportKnowledgeProject(store, project.id, join(root, "export"), attachments, { applicationVersion: "test" });
  // Use a separate isolated target with the same principals, without the project.
  (store as unknown as {database:import("better-sqlite3").Database}).database.exec("DELETE FROM knowledge_idempotency; DELETE FROM knowledge_attachments; DELETE FROM knowledge_history; DELETE FROM knowledge_tasks; DELETE FROM knowledge_project_grants; DELETE FROM knowledge_projects; DELETE FROM knowledge_idempotency;");
  fs.rmSync(attachments, { recursive: true });
  run = () => importKnowledgeProject(store, join(root, "export"), attachments, { author });
}
if (operation === "export") {
  upload();
  run = () => exportKnowledgeProject(store, project.id, join(root, "export"), attachments, { applicationVersion: "test" });
}
fs.writeFileSync(join(root, "fixture.json"), JSON.stringify({ token, projectId: project.id, taskId: task.id, sha256, size: bytes.length }), { mode: 0o600 });
function hold() {
  process.send?.({ point, operation });
  // Flush IPC before pausing synchronously inside the filesystem/SQL boundary.
  const deadline = Date.now() + 100;
  while (Date.now() < deadline) { /* bounded IPC handoff */ }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
if (operation === "export") {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const publishing = to === join(fs.realpathSync(root), "export");
    if (publishing && point === "before-rename") hold();
    rename(from, to);
    if (publishing && point === "after-rename") hold();
  };
  syncBuiltinESMExports();
} else if (point === "before-commit") {
  owned.database.function("hold_publication", hold);
  owned.database.exec("CREATE TEMP TRIGGER hold_attachment AFTER INSERT ON knowledge_attachments BEGIN SELECT hold_publication(); END;");
} else {
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    if (point === "before-file") hold();
    link(from, to);
    if (point === "after-file") hold();
  };
  syncBuiltinESMExports();
}
await run();
throw new Error("Crash fixture missed the requested boundary.");

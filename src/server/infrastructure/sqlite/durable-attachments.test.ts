// test-tier: heavy (child processes, durable SQLite stores)
import { maintainSecurityFence } from "../../bootstrap/security-maintenance";
import { resolveAppPaths } from "../../paths";
import { createAttachment } from "./fixtures/attachment-content-fixture";
import { resumeFixtureSecurity } from "./fixtures/protected-security";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { acquireControllerLock } from "@/server/controller-lock";
import { AuthenticationService } from "@/server/modules/authentication";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { executeLocalHubImport, exportKnowledgeProject, importKnowledgeProject, prepareProjectImport, type HubImportPlan } from "@/server/modules/knowledge";
import { SqliteStateStore } from "./index";

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

/** Starts the worker on `root` and kills it at `point`. */
async function interrupted(root: string, operation: string, point: string) {
  const child = fork(fileURLToPath(new URL("./fixtures/attachment-crash-worker.ts", import.meta.url)), [root, operation, point], {
    execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let stderr = ""; child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
  const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 5000);
  try {
    const message = once(child, "message", { signal: abort.signal });
    const ended = once(child, "exit").then(() => { throw new Error(`Crash fixture exited early: ${stderr}`); });
    expect((await Promise.race([message, ended]))[0]).toEqual({ point, operation });
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) { const ended = once(child, "exit"); child.kill("SIGKILL"); expect((await ended)[1]).toBe("SIGKILL"); }
  }
}

describe("attachment publication process interruption", () => {
  for (const operation of ["upload", "hub", "project"]) {
    it.each(["before-file", "after-file", "before-commit"])(`${operation} recovers after SIGKILL at %s without a missing committed object`, async point => {
      const root = mkdtempSync(join(tmpdir(), ".attachment-crash-")); roots.push(root);
      await interrupted(root, operation, point);
      const metadata = JSON.parse(readFileSync(join(root, "fixture.json"), "utf8")) as { token: string; projectId: string; taskId: string; sha256: string; size: number };
      const directory = join(root, "attachments"), path = join(directory, metadata.sha256.slice(0, 2), metadata.sha256);
      expect(existsSync(path)).toBe(point !== "before-file");
      // Only the Hub worker ran under the controller lock; it died holding it.
      const lockPath = join(root, "state", "controller.lock");
      expect(existsSync(lockPath)).toBe(operation === "hub");
      const databasePath=join(root,"state.sqlite3");
      const status=maintainSecurityFence({...resolveAppPaths(root),databasePath},{action:"inspect"});
      // Pure attachment interruption preserves credentials. Hub/project creation
      // changes authority; its uncertain transaction requires explicit quarantine.
      if(operation==="upload")expect(status.trusted).toBe(true);
      if(!status.trusted)await resumeFixtureSecurity(databasePath);
      const store = new SqliteStateStore(databasePath);
      try {
        const authentication = new AuthenticationService(store);
        // The quarantine removed the restored installation token; only the
        // explicit protected issuance of a fresh one restores authority.
        if(!status.trusted)expect(authentication.authenticateInstallation(metadata.token)).toBeNull();
        const installation=authentication.authenticateInstallation(status.trusted?metadata.token:authentication.generateToken("fixture").token)!;
        expect(installation).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
        const target = operation === "hub" ? "imported" : metadata.projectId;
        expect(store.exportKnowledgeProject(target)?.attachments ?? []).toHaveLength(0);
        const bytes = Buffer.from("process interruption attachment");
        if (operation === "upload") createAttachment(store, directory, { principalId: installation.principalId, authenticationMethod: "installation_token" }, { projectId: target, recordKind: "task", recordId: metadata.taskId, filename: "proof.txt", mediaType: "text/plain", data: bytes });
        if (operation === "hub") {
          // The interrupted batch stays the operator's, staged and resumable.
          expect(store.getHubImport("crash-batch")).toMatchObject({ status: "staging", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
          // The dead worker's lock record is stale: a new acquisition replaces it and resumes the batch.
          const lock = acquireControllerLock(lockPath);
          try {
            expect(executeLocalHubImport(store, lock, { plan: JSON.parse(readFileSync(join(root, "plan.json"), "utf8")) as HubImportPlan, targetProjectId: target, targetProjectName: "Imported", attachmentDirectory: directory, batchId: "crash-batch" }, undefined, plan => plan, () => bytes))
              .toMatchObject({ id: "crash-batch", status: "published", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
          } finally { lock.release(); }
          expect(existsSync(lockPath)).toBe(false);
        }
        if (operation === "project") await importKnowledgeProject(store, join(root, "export"), directory, { author: installation });
        expect(store.exportKnowledgeProject(target)?.attachments).toHaveLength(1);
        expect(readFileSync(path)).toEqual(bytes);
      } finally { store.close(); }
      expect(existsSync(`${join(root, "state.sqlite3")}.owner.lock`)).toBe(false);
    });
  }

  it.each(["before-rename", "after-rename"])("leaves an export killed %s either absent beside its staging directory or whole", async point => {
    const root = mkdtempSync(join(tmpdir(), ".attachment-crash-")); roots.push(root);
    await interrupted(root, "export", point);
    const { projectId } = JSON.parse(readFileSync(join(root, "fixture.json"), "utf8")) as { projectId: string };
    const destination = join(root, "export"), attachments = join(root, "attachments"), staged = () => readdirSync(root).filter(name => name.startsWith(".export.partial-"));
    expect(existsSync(destination)).toBe(point === "after-rename");
    expect(staged()).toHaveLength(point === "after-rename" ? 0 : 1);
    const store = new SqliteStateStore(join(root, "state.sqlite3"));
    try {
      const again = exportKnowledgeProject(store, projectId, destination, attachments, { applicationVersion: "test" });
      if (point === "after-rename") await expect(again).rejects.toMatchObject({ reason: "export_destination_exists" });
      else await again;
      // Either way the destination is a whole bundle: every record of it is already here.
      const { snapshot } = await prepareProjectImport(store, destination, attachments, { projectId });
      expect(snapshot.attachments).toHaveLength(1);
    } finally { store.close(); }
    expect(staged()).toHaveLength(point === "after-rename" ? 0 : 1);
  });
});
